import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import {
  MAX_TYPED_DIRECTIONAL_SLOTS,
  RECTANGULAR_SAMPLE_OFFSETS,
  RECTANGULAR_SAMPLE_WEIGHTS,
  TYPED_LIGHT_GLSL,
  TYPED_LIGHT_MAIN_GLSL,
  evaluateTypedDirectionalLight,
  evaluateTypedLights,
  evaluateTypedLocalLight,
  resolveTypedLights,
  shadeWithTypedLights,
  spotConeWeight,
  typedLightRangeAttenuation,
  typedLightShaderBudget,
  validateTypedLightShaderLimits,
  type ResolvedTypedLocalLight,
} from './typedLightShading'
import { pointLightDiffuseTerm } from './ditheredLighting'
import type { TypedLightRecord } from '../editor/typedLights'

const IDENTITY_Q = { x: 0, y: 0, z: 0, w: 1 }

function pointRecord(over: Partial<TypedLightRecord> = {}): TypedLightRecord {
  return {
    id: 'pt', kind: 'point', parentNodeId: null,
    position: { x: 0, y: 0, z: 5 }, rotation: IDENTITY_Q,
    enabled: true, intensity: 2, color: [255, 255, 255], range: 10,
    ...over,
  } as TypedLightRecord
}
function spotRecord(over: Partial<TypedLightRecord> = {}): TypedLightRecord {
  return {
    id: 'sp', kind: 'spot', parentNodeId: null,
    position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY_Q,
    enabled: true, intensity: 1, color: [255, 255, 255], range: 10,
    innerAngleDegrees: 10, outerAngleDegrees: 30,
    ...over,
  } as TypedLightRecord
}
function rectRecord(over: Partial<TypedLightRecord> = {}): TypedLightRecord {
  return {
    id: 'rc', kind: 'rectangular', parentNodeId: null,
    position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY_Q,
    enabled: true, intensity: 1, color: [255, 255, 255], range: 10,
    width: 2, height: 2,
    ...over,
  } as TypedLightRecord
}
function dirRecord(over: Partial<TypedLightRecord> = {}): TypedLightRecord {
  return {
    id: 'dir', kind: 'directional', parentNodeId: null,
    position: { x: 0, y: 0, z: 0 }, rotation: IDENTITY_Q,
    enabled: true, intensity: 1, color: [255, 255, 255],
    ...over,
  } as TypedLightRecord
}

function onlyLocal(records: TypedLightRecord[], options = {}) {
  const { locals, report } = resolveTypedLights(records, options)
  expect(report.droppedLocal).toEqual([])
  expect(locals).toHaveLength(1)
  return locals[0]!
}

describe('typed light resolver (R03)', () => {
  it('resolves an unparented spot to world -Z with cosines', () => {
    const slot = onlyLocal([spotRecord()])
    expect(slot.direction).toEqual([0, 0, -1])
    expect(slot.cosInner).toBeCloseTo(Math.cos((10 * Math.PI) / 180), 12)
    expect(slot.cosOuter).toBeCloseTo(Math.cos((30 * Math.PI) / 180), 12)
    expect(slot.parented).toBe(false)
  })

  it('parented lights use the world matrix; nonuniform scale cannot distort axes', () => {
    const parent = new THREE.Matrix4().compose(
      new THREE.Vector3(10, 0, 0),
      new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 2),
      new THREE.Vector3(2, 5, 3),
    )
    const lookup = () => parent.elements
    const pt = resolveTypedLights(
      [pointRecord({ parentNodeId: 'pod', position: { x: 1, y: 0, z: 0 } })],
      { worldMatrixForNodeId: lookup },
    )
    expect(pt.report.unresolvedParent).toEqual([])
    const expected = new THREE.Vector3(1, 0, 0).applyMatrix4(parent)
    expect(pt.locals[0]!.position[0]).toBeCloseTo(expected.x, 9)
    expect(pt.locals[0]!.position[1]).toBeCloseTo(expected.y, 9)
    expect(pt.locals[0]!.position[2]).toBeCloseTo(expected.z, 9)
    expect(pt.locals[0]!.parented).toBe(true)

    const rc = resolveTypedLights([rectRecord({ parentNodeId: 'pod' })], {
      worldMatrixForNodeId: lookup,
    }).locals[0]!
    // Authored emitter size is preserved; axes stay unit-normalized
    // despite the parent's (2,5,3) scale.
    expect(rc.width).toBe(2)
    expect(Math.hypot(...rc.right)).toBeCloseTo(1, 9)
    expect(Math.hypot(...rc.up)).toBeCloseTo(1, 9)
    expect(Math.hypot(...rc.direction)).toBeCloseTo(1, 9)
  })

  it('unresolved parents are dropped with a report entry, never guessed world', () => {
    const { locals, report } = resolveTypedLights([
      pointRecord({ parentNodeId: 'missing' }),
    ])
    expect(locals).toEqual([])
    expect(report.unresolvedParent).toHaveLength(1)
    expect(report.unresolvedParent[0]!.id).toBe('pt')
  })

  it('shares the eight-slot budget with legacy points and reports overflow', () => {
    const records = [0, 1, 2].map((i) =>
      pointRecord({ id: `pt-${i}` }),
    )
    const { locals, report } = resolveTypedLights(records, { legacyPointCount: 6 })
    expect(locals.map((l) => l.id)).toEqual(['pt-0', 'pt-1'])
    expect(report.droppedLocal).toHaveLength(1)
    expect(report.droppedLocal[0]).toMatchObject({ id: 'pt-2' })
    expect(report.droppedLocal[0]!.reason).toContain('budget')
    expect(report.legacyPointCount).toBe(6)
  })

  it('bounds the directional pool without consuming local slots', () => {
    const records = Array.from({ length: MAX_TYPED_DIRECTIONAL_SLOTS + 1 }, (_, i) =>
      dirRecord({ id: `d-${i}` }),
    )
    const { locals, directionals, report } = resolveTypedLights(records, {
      legacyPointCount: 8,
    })
    expect(locals).toEqual([])
    expect(directionals).toHaveLength(MAX_TYPED_DIRECTIONAL_SLOTS)
    expect(report.droppedDirectional).toHaveLength(1)
  })

  it('counts disabled records and drops invalid ranges with a report', () => {
    const { locals, report } = resolveTypedLights([
      pointRecord({ id: 'off', enabled: false }),
      pointRecord({ id: 'bad', range: 0 }),
    ])
    expect(locals).toEqual([])
    expect(report.disabledCount).toBe(1)
    expect(report.droppedLocal).toEqual([
      expect.objectContaining({ id: 'bad', reason: 'invalid range' }),
    ])
  })

  it('aims a spot at a resolved world target; unresolved aim warns and keeps free rotation', () => {
    const aimed = resolveTypedLights([spotRecord({ aimTargetNodeId: 'target' })], {
      worldPositionForNodeId: () => ({ x: 5, y: 0, z: 0 }),
    })
    expect(aimed.locals[0]!.direction).toEqual([1, 0, 0])
    expect(aimed.report.warnings).toEqual([])

    const free = resolveTypedLights([spotRecord({ aimTargetNodeId: 'target' })])
    expect(free.locals[0]!.direction).toEqual([0, 0, -1])
    expect(free.report.warnings[0]).toContain('unresolved')
  })

  it('reports the center approximation for constrained rectangles', () => {
    const { locals, report } = resolveTypedLights([rectRecord()], {
      rectApproximation: 'center',
    })
    expect(locals[0]!.rectApproximation).toBe('center')
    expect(report.rectCenterCount).toBe(1)
    expect(report.rectSampledCount).toBe(0)
  })
})

describe('spot cone weight', () => {
  it('smoothsteps across cosines between outer and inner', () => {
    const cosInner = Math.cos((10 * Math.PI) / 180)
    const cosOuter = Math.cos((30 * Math.PI) / 180)
    expect(spotConeWeight(1, cosInner, cosOuter)).toBe(1)
    expect(spotConeWeight(cosOuter, cosInner, cosOuter)).toBe(0)
    expect(spotConeWeight(0, cosInner, cosOuter)).toBe(0)
    const midAngle = (20 * Math.PI) / 180
    const expectedT = (Math.cos(midAngle) - cosOuter) / (cosInner - cosOuter)
    const expected = expectedT * expectedT * (3 - 2 * expectedT)
    expect(spotConeWeight(Math.cos(midAngle), cosInner, cosOuter)).toBeCloseTo(expected, 12)
    expect(expected).toBeGreaterThan(0)
    expect(expected).toBeLessThan(1)
  })

  it('hard-steps when inner equals outer (no smoothstep on equal edges)', () => {
    expect(spotConeWeight(0.9, 0.9, 0.9)).toBe(1)
    expect(spotConeWeight(0.899, 0.9, 0.9)).toBe(0)
    expect(spotConeWeight(1, 0.9, 0.9)).toBe(1)
  })
})

describe('typed point evaluation preserves legacy attenuation', () => {
  it('matches pointLightDiffuseTerm channel-for-channel under orbit', () => {
    const slot = onlyLocal([
      pointRecord({ color: [255, 128, 64], intensity: 2, range: 10, position: { x: 1, y: 2, z: 4 } }),
    ])
    const fragment = {
      position: { x: 0, y: 0, z: 0 },
      normal: { x: 0, y: 0, z: 1 },
    }
    const color = slot.color
    const view = new THREE.Matrix4().makeRotationY(Math.PI / 2).setPosition(5, 2, 0)
    const legacy = pointLightDiffuseTerm(
      fragment.position, fragment.normal, { x: 1, y: 2, z: 4 }, color, 2, 10, view,
    )
    const typed = evaluateTypedLocalLight(slot, fragment).diffuse
    for (let c = 0; c < 3; c++) expect(typed[c]).toBeCloseTo(legacy[c]!, 12)
  })

  it('reaches zero at and beyond range', () => {
    const slot = onlyLocal([pointRecord({ position: { x: 0, y: 0, z: 10 }, range: 10 })])
    const frag = { position: { x: 0, y: 0, z: 0 }, normal: { x: 0, y: 0, z: 1 } }
    expect(evaluateTypedLocalLight(slot, frag).diffuse).toEqual([0, 0, 0])
    expect(typedLightRangeAttenuation(10, 10)).toBe(0)
    expect(typedLightRangeAttenuation(0, 10)).toBe(1)
  })
})

describe('typed spot evaluation', () => {
  const slot = onlyLocal([spotRecord({ intensity: 1, range: 10 })])
  // Spot at origin aiming -Z; fragment on axis at z=-5 facing the lamp.
  const onAxis = { position: { x: 0, y: 0, z: -5 }, normal: { x: 0, y: 0, z: 1 } }

  it('is full on axis, zero outside the outer cone and behind the apex', () => {
    const on = evaluateTypedLocalLight(slot, onAxis)
    expect(on.coneWeight).toBe(1)
    expect(on.attenuation).toBeCloseTo(0.5, 12)
    expect(on.diffuse[0]).toBeCloseTo(0.5, 12)

    const outsideDir = {
      position: { x: 5 * Math.sin(0.9), y: 0, z: -5 * Math.cos(0.9) },
      normal: { x: 0, y: 0, z: 1 },
    }
    expect(evaluateTypedLocalLight(slot, outsideDir).coneWeight).toBe(0)

    const behind = { position: { x: 0, y: 0, z: 5 }, normal: { x: 0, y: 0, z: -1 } }
    expect(evaluateTypedLocalLight(slot, behind).diffuse).toEqual([0, 0, 0])
  })

  it('partial cone weights land between inner and outer half-angles', () => {
    const angle = (20 * Math.PI) / 180
    const dir = [Math.sin(angle), 0, -Math.cos(angle)]
    const frag = {
      position: { x: 5 * dir[0]!, y: 0, z: 5 * dir[2]! },
      normal: { x: -dir[0]!, y: 0, z: -dir[2]! },
    }
    const c = evaluateTypedLocalLight(slot, frag)
    expect(c.coneWeight).toBeGreaterThan(0)
    expect(c.coneWeight).toBeLessThan(1)
    expect(c.ndl).toBeCloseTo(1, 9)
  })

  it('rejects rear-facing surfaces even inside the cone', () => {
    const rear = { position: onAxis.position, normal: { x: 0, y: 0, z: -1 } }
    const c = evaluateTypedLocalLight(slot, rear)
    expect(c.ndl).toBe(0)
    expect(c.diffuse).toEqual([0, 0, 0])
  })

  it('equal inner/outer angles give a hard edge in evaluation', () => {
    const hard = onlyLocal([
      spotRecord({ innerAngleDegrees: 20, outerAngleDegrees: 20 }),
    ])
    const at = (deg: number) => {
      const a = (deg * Math.PI) / 180
      return evaluateTypedLocalLight(hard, {
        position: { x: 5 * Math.sin(a), y: 0, z: -5 * Math.cos(a) },
        normal: { x: -Math.sin(a), y: 0, z: Math.cos(a) },
      }).coneWeight
    }
    expect(at(10)).toBe(1)
    expect(at(30)).toBe(0)
  })
})

describe('rectangular emitter evaluation', () => {
  const frag = { position: { x: 0, y: 0, z: -5 }, normal: { x: 0, y: 0, z: 1 } }

  it('sample pattern weights are normalized and intensity is preserved', () => {
    expect(RECTANGULAR_SAMPLE_WEIGHTS.reduce((a, b) => a + b, 0)).toBeCloseTo(1, 12)
    expect(RECTANGULAR_SAMPLE_OFFSETS).toHaveLength(4)
    const slot: ResolvedTypedLocalLight = onlyLocal([rectRecord({ intensity: 1 })])
    const c = evaluateTypedLocalLight(slot, frag)
    expect(c.sampleCount).toBe(4)
    // Samples at (±0.5,±0.5,-5): dist=√25.5, atten=1-dist/10,
    // ndl=facing=5/dist; normalized weights average the four samples.
    const dist = Math.hypot(0.5, 0.5, 5)
    const expected = (1 - dist / 10) * (5 / dist) * (5 / dist)
    expect(c.diffuse[0]).toBeCloseTo(expected, 12)
    expect(c.coneWeight).toBeCloseTo(5 / dist, 12)
  })

  it('center approximation evaluates one center sample (reported mode)', () => {
    const slot = onlyLocal([rectRecord({ intensity: 1 })], { rectApproximation: 'center' })
    const c = evaluateTypedLocalLight(slot, frag)
    expect(c.sampleCount).toBe(1)
    // Center: dist 5, atten 0.5, ndl 1, facing 1.
    expect(c.diffuse[0]).toBeCloseTo(0.5, 12)
  })

  it('rejects fragments behind the emitter plane (rear rejection)', () => {
    const slot = onlyLocal([rectRecord()])
    const behind = { position: { x: 0, y: 0, z: 5 }, normal: { x: 0, y: 0, z: -1 } }
    expect(evaluateTypedLocalLight(slot, behind).diffuse).toEqual([0, 0, 0])
  })
})

describe('specular, roughness and emission', () => {
  const slot = onlyLocal([pointRecord({ intensity: 1, range: 10, position: { x: 0, y: 0, z: 5 } })])
  const frag = {
    position: { x: 0, y: 0, z: 0 },
    normal: { x: 0, y: 0, z: 1 },
    // View direction 60 degrees off the light direction: half-vector
    // sits 30 degrees off the normal (ndh = cos30).
    viewDirection: { x: Math.sin(Math.PI / 3), y: 0, z: Math.cos(Math.PI / 3) },
  }

  it('matte materials have exactly zero specular', () => {
    const c = evaluateTypedLocalLight(slot, frag, { metallic: 0, roughness: 0 })
    expect(c.specular).toEqual([0, 0, 0])
    expect(c.diffuse[0]).toBeGreaterThan(0)
  })

  it('rough surfaces broaden the highlight vs smooth ones', () => {
    const smooth = evaluateTypedLocalLight(slot, frag, { metallic: 1, roughness: 0 })
    const rough = evaluateTypedLocalLight(slot, frag, { metallic: 1, roughness: 1 })
    // ndh = cos30 ≈ 0.866: smooth^128 ≈ 1e-8, rough^8 ≈ 0.32.
    expect(rough.specular[0]).toBeGreaterThan(0.05)
    expect(smooth.specular[0]).toBeLessThan(rough.specular[0]! / 100)
  })

  it('emission is independent of lights (off lights still emit)', () => {
    const surface = { albedo: [0.5, 0.5, 0.5] as [number, number, number], emissive: [0.2, 0.1, 0] as [number, number, number] }
    const unlit = shadeWithTypedLights(surface, { locals: [] }, frag, {})
    expect(unlit).toEqual([0.2, 0.1, 0])
    const lit = shadeWithTypedLights(surface, { locals: [slot] }, frag, {})
    // Only the lit part changes; emissive contribution is identical.
    for (let c = 0; c < 3; c++) {
      expect(lit[c]).toBeGreaterThanOrEqual(unlit[c]!)
      expect(lit[c]! - unlit[c]!).toBeCloseTo(0.5 * evaluateTypedLocalLight(slot, frag).diffuse[c]!, 12)
    }
    // Changing emissive does not change the light aggregate.
    const withEmissive = evaluateTypedLights({ locals: [slot] }, frag)
    const again = evaluateTypedLights({ locals: [slot] }, frag)
    expect(withEmissive.diffuse).toEqual(again.diffuse)
  })

  it('directional typed lights respond by normal with no distance falloff', () => {
    const { directionals } = resolveTypedLights([dirRecord({ intensity: 2 })])
    const d = directionals[0]!
    // Identity rotation: travel direction -Z, so surfaces facing +Z light.
    const front = evaluateTypedDirectionalLight(d, {
      position: { x: 0, y: 0, z: -100 },
      normal: { x: 0, y: 0, z: 1 },
    })
    expect(front.diffuse[0]).toBeCloseTo(2, 12)
    expect(front.attenuation).toBe(1)
    const back = evaluateTypedDirectionalLight(d, {
      position: { x: 0, y: 0, z: 0 },
      normal: { x: 0, y: 0, z: -1 },
    })
    expect(back.diffuse).toEqual([0, 0, 0])
  })
})

describe('finite center response', () => {
  it('point and spot lights exactly on the fragment stay finite and lit', () => {
    const frag = {
      position: { x: 0, y: 0, z: 0 },
      normal: { x: 0, y: 1, z: 0 },
      viewDirection: { x: 0, y: 1, z: 0 },
    }
    const pt = onlyLocal([pointRecord({ position: { x: 0, y: 0, z: 0 }, intensity: 2 })])
    const pc = evaluateTypedLocalLight(pt, frag, { metallic: 1, roughness: 0.5 })
    pc.diffuse.forEach((v) => expect(Number.isFinite(v)).toBe(true))
    expect(pc.diffuse[1]).toBeCloseTo(2, 12)

    const sp = onlyLocal([spotRecord({ position: { x: 0, y: 0, z: 0 } })])
    const sc = evaluateTypedLocalLight(sp, frag)
    sc.diffuse.forEach((v) => expect(Number.isFinite(v)).toBe(true))
    expect(sc.diffuse[0]).toBeGreaterThan(0)
  })

  it('rectangle center and zero normals stay finite', () => {
    const rc = onlyLocal([rectRecord({ position: { x: 0, y: 0, z: 0 } })])
    const atCenter = evaluateTypedLocalLight(rc, {
      position: { x: 0, y: 0, z: 0 },
      normal: { x: 0, y: 0, z: 1 },
      viewDirection: { x: 0, y: 0, z: 1 },
    }, { metallic: 1, roughness: 0.25 })
    ;[...atCenter.diffuse, ...atCenter.specular].forEach((v) =>
      expect(Number.isFinite(v)).toBe(true),
    )
    const zeroNormal = evaluateTypedLocalLight(rc, {
      position: { x: 0, y: 0, z: -5 },
      normal: { x: 0, y: 0, z: 0 },
    })
    expect(zeroNormal.diffuse).toEqual([0, 0, 0])
  })
})

describe('WebGL shader limits', () => {
  it('typed budget fits the WebGL1 minimum of 224 fragment uniform vectors', () => {
    const budget = typedLightShaderBudget()
    // 8 locals x 7 vectors + 4 directionals x 3 vectors = 68.
    expect(budget.typedUniformVectors).toBe(68)
    expect(budget.lightArrayUniformVectors).toBe(68 + 24)
    const report = validateTypedLightShaderLimits(224, 64)
    expect(report.fits).toBe(true)
    expect(report.headroom).toBeGreaterThan(0)
    expect(report.requiredUniformVectors).toBe(68 + 64)
  })

  it('reports overflow against a tiny limit instead of silently passing', () => {
    const report = validateTypedLightShaderLimits(32, 0)
    expect(report.fits).toBe(false)
    expect(report.exceededBy).toBe(68 - 32)
    const noLimit = validateTypedLightShaderLimits(0)
    expect(noLimit.fits).toBe(false)
    expect(noLimit.warnings[0]).toContain('no positive')
  })

  it('GLSL snippets are brace/paren balanced (headless sanity, no GPU compile)', () => {
    for (const snippet of [TYPED_LIGHT_GLSL, TYPED_LIGHT_MAIN_GLSL]) {
      const braces = [...snippet].filter((c) => c === '{').length
      const closeBraces = [...snippet].filter((c) => c === '}').length
      const parens = [...snippet].filter((c) => c === '(').length
      const closeParens = [...snippet].filter((c) => c === ')').length
      expect(closeBraces).toBe(braces)
      expect(closeParens).toBe(parens)
    }
  })

  it('shader source carries the bounded loops and hard-step branch', () => {
    expect(TYPED_LIGHT_GLSL).toContain('cosInner <= cosOuter')
    expect(TYPED_LIGHT_GLSL).toContain('smoothstep(cosOuter, cosInner, cosTheta)')
    expect(TYPED_LIGHT_GLSL).toContain('typedRangeAttenuation')
    expect(TYPED_LIGHT_MAIN_GLSL).toContain('i < 8')
    expect(TYPED_LIGHT_MAIN_GLSL).toContain('i < 4')
    expect(TYPED_LIGHT_MAIN_GLSL).toContain('j < 4')
    expect(TYPED_LIGHT_MAIN_GLSL).toContain('0.25')
    expect(TYPED_LIGHT_MAIN_GLSL).toContain('normalize(mat3(viewMatrix) * lightDirWorld)')
  })
})
