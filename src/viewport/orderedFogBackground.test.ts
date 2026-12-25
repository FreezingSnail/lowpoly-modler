/**
 * 3.29 headless CPU + GLSL mirror tests for the sky background pass
 * (`backgroundPolicy: 'sky'`). No GPU or host pixel parity is claimed here:
 * the shipped GLSL source is pinned and its per-pixel arithmetic is mirrored
 * in JS against the `applyOrderedFogToBackground` CPU contract.
 */

import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { createProject } from '../editor/document'
import {
  ORDERED_FOG_CELL_PHASE,
  ORDERED_FOG_GLSL,
  applyOrderedFogToBackground,
  orderedFogBayerThreshold,
  orderedFogHeightOpticalDepth,
  orderedFogMixedCoverage,
  orderedFogScreenCell,
  orderedFogUniformPack,
  orderedFogVisibleInterval,
  orderedFogWorldCell,
  orderedFogWorldProjectedCoordinates,
  resolveOrderedFog,
  type OrderedFogRecord,
  type OrderedFogVec3,
  type ResolvedOrderedFog,
} from './orderedFog'
import {
  ORDERED_FOG_BACKGROUND_FRAGMENT_SHADER,
  ORDERED_FOG_BACKGROUND_SHADER_MARKER,
  ORDERED_FOG_BACKGROUND_VERTEX_SHADER,
  createDitheredLightingState,
  createOrderedFogBackgroundPass,
  orderedFogBackgroundPassActive,
} from './ditheredLighting'
import { DocumentScene } from './sceneObjects'

function fogOf(record: OrderedFogRecord): ResolvedOrderedFog {
  return resolveOrderedFog(record)!
}

/**
 * Line-by-line JS transcription of `ORDERED_FOG_BACKGROUND_FRAGMENT_SHADER`
 * after ray/cell reconstruction. `threshold` is `orderedFogBayer4(fogCell)`
 * (CPU mirror `orderedFogBayerThreshold`), `effectiveStrength` is the
 * (footprint-faded) `fogStrength`, and `clearLinear` is the host's linear
 * working-space clear colour. Composition mirrors `orderedFogBackground(...,
 * uOrderedFogTint, fogCoverage, 1.0)`.
 */
function glslMirrorBackgroundPixel(input: {
  readonly fog: ResolvedOrderedFog
  readonly clearLinear: readonly [number, number, number]
  readonly clearAlpha: number
  readonly cameraY: number
  readonly directionY: number
  readonly threshold: number
  readonly effectiveStrength: number
}): { readonly rgb: [number, number, number]; readonly alpha: number; readonly coverage: number } {
  const pack = orderedFogUniformPack(input.fog)
  const inA = Math.min(1, Math.max(0, input.clearAlpha))
  // Zero-length sky interval leaves the clear colour/alpha untouched.
  const clear = Math.max(pack.paramsA[2]!, 0)
  const len = Math.max(pack.paramsC[3]! - clear, 0)
  if (len <= 0) {
    return { rgb: [...input.clearLinear], alpha: inA, coverage: 0 }
  }
  // orderedFogEvaluate(-1.0, cameraPosition.y, worldDir.y, ..., skyDistance, 1.0)
  const t1 = clear + len
  const tauDistance = Math.max(pack.paramsA[0]!, 0) * len
  const tauHeight = orderedFogHeightOpticalDepth(
    input.fog,
    input.cameraY,
    input.directionY,
    clear,
    t1,
  )
  const tau = Math.min(16, Math.max(0, tauDistance + tauHeight))
  const continuousCoverage = 1 - Math.exp(-tau)
  const fogStrength = Math.min(1, Math.max(0, input.effectiveStrength))
  const coverage = orderedFogMixedCoverage(
    continuousCoverage,
    pack.paramsB[0]!,
    input.threshold,
    fogStrength,
  )
  // orderedFogBackground(clear, fogColor, coverage, 1.0)
  const fogColor = pack.tint
  const outA = coverage + inA * (1 - coverage)
  const premultiplied: [number, number, number] = [0, 1, 2].map((i) =>
    fogColor[i]! * coverage + input.clearLinear[i]! * inA * (1 - coverage),
  ) as [number, number, number]
  const rgb: [number, number, number] =
    outA > 1e-9
      ? [premultiplied[0] / outA, premultiplied[1] / outA, premultiplied[2] / outA]
      : [...fogColor]
  return { rgb, alpha: outA, coverage }
}

/** GLSL frustum-ray reconstruction (inverse projection + camera world basis), mirrored. */
function glslMirrorRay(
  camera: THREE.Camera,
  ndcX: number,
  ndcY: number,
): OrderedFogVec3 {
  const near = new THREE.Vector4(ndcX, ndcY, -1, 1).applyMatrix4(
    camera.projectionMatrixInverse,
  )
  const far = new THREE.Vector4(ndcX, ndcY, 1, 1).applyMatrix4(
    camera.projectionMatrixInverse,
  )
  const viewDir = new THREE.Vector3(
    far.x / far.w - near.x / near.w,
    far.y / far.w - near.y / near.w,
    far.z / far.w - near.z / near.w,
  )
  const worldDir = viewDir
    .applyMatrix3(new THREE.Matrix3().setFromMatrix4(camera.matrixWorld))
    .normalize()
  return { x: worldDir.x, y: worldDir.y, z: worldDir.z }
}

describe('orderedFogBackground pass GLSL source (3.29)', () => {
  it('pins the sky-distance evaluator, over-composite, colour space and no-random contract', () => {
    const fragment = ORDERED_FOG_BACKGROUND_FRAGMENT_SHADER
    expect(fragment).toContain(ORDERED_FOG_BACKGROUND_SHADER_MARKER)
    expect(fragment).toContain('vec4 orderedFogEvaluate(')
    expect(fragment).toContain('vec4 orderedFogBackground(')
    expect(fragment).toContain('vec4 orderedFogCompositePremultiplied(')
    expect(fragment).toMatch(/orderedFogEvaluate\(\s*-1\.0,/)
    expect(fragment).toMatch(/uOrderedFogParamsC\.w,\s*1\.0\s*\)/)
    expect(fragment).toMatch(
      /background\s*=\s*orderedFogBackground\(\s*uOrderedFogBackgroundClear,\s*uOrderedFogTint,\s*fogCoverage,\s*1\.0\s*\)/,
    )
    expect(fragment).toContain('uOrderedFogBackgroundInvProjection')
    expect(fragment).toContain('uOrderedFogBackgroundCameraWorld')
    expect(fragment).toContain('uOrderedFogBackgroundCameraPosition')
    expect(fragment).toContain('#include <tonemapping_fragment>')
    expect(fragment).toContain('#include <colorspace_fragment>')
    expect(fragment).not.toMatch(/Math\.random|random\(|fract\(\s*sin\(|uFrame|uTimeSeconds/)
    expect(ORDERED_FOG_GLSL).toContain('float orderedFogBayer4(')
    expect(ORDERED_FOG_BACKGROUND_VERTEX_SHADER).toContain(
      'gl_Position = vec4(position.xy, 0.999999, 1.0);',
    )
  })

  it('reconstructs perspective and orthographic frustum rays from the real camera', () => {
    const perspective = new THREE.PerspectiveCamera(60, 2, 0.1, 500)
    perspective.position.set(3, 7, -12)
    perspective.lookAt(3, 7, 0)
    perspective.updateMatrixWorld(true)
    perspective.updateProjectionMatrix()
    const forward = glslMirrorRay(perspective, 0, 0)
    expect(forward.x).toBeCloseTo(0, 6)
    expect(forward.y).toBeCloseTo(0, 6)
    expect(forward.z).toBeCloseTo(1, 6)
    const corner = glslMirrorRay(perspective, 1, 1)
    // Camera faces world +Z, so its right vector is world -X.
    const expected = new THREE.Vector3(-Math.tan(Math.PI / 6) * 2, Math.tan(Math.PI / 6), 1).normalize()
    expect(corner.x).toBeCloseTo(expected.x, 6)
    expect(corner.y).toBeCloseTo(expected.y, 6)
    expect(corner.z).toBeCloseTo(expected.z, 6)

    const ortho = new THREE.OrthographicCamera(-10, 10, 5, -5, 0.1, 500)
    ortho.position.set(0, 2, 10)
    ortho.lookAt(0, 2, 0)
    ortho.updateMatrixWorld(true)
    ortho.updateProjectionMatrix()
    const orthoCenter = glslMirrorRay(ortho, 0, 0)
    const orthoCorner = glslMirrorRay(ortho, 1, 1)
    expect(orthoCenter.x).toBeCloseTo(0, 6)
    expect(orthoCenter.y).toBeCloseTo(0, 6)
    expect(orthoCenter.z).toBeCloseTo(-1, 6)
    expect(orthoCorner.x).toBeCloseTo(0, 6)
    expect(orthoCorner.y).toBeCloseTo(0, 6)
    expect(orthoCorner.z).toBeCloseTo(-1, 6)
  })
})

describe('orderedFogBackground CPU contract vs GLSL mirror', () => {
  it('matches coverage/rgb/alpha across sky directions, heights, densities and Bayer cells', () => {
    const directions: OrderedFogVec3[] = [
      { x: 0, y: 0, z: 1 },
      { x: 0.6, y: 0.3, z: -0.74 },
      { x: -0.2, y: -0.9, z: 0.38 },
    ]
    const cases: OrderedFogRecord[] = [
      { density: 0.005, heightDensity: 0.002, clearDistance: 30, skyDistance: 220, levels: 4, orderedStrength: 0.9, tint: [118, 118, 112], referenceHeight: 0, heightScale: 3.5, backgroundPolicy: 'sky' },
      { density: 0.02, heightDensity: 0.05, clearDistance: 4, skyDistance: 60, levels: 8, orderedStrength: 1, tint: [180, 90, 40], scattering: 1.5, referenceHeight: 10, heightScale: 2, backgroundPolicy: 'sky' },
      { density: 0, heightDensity: 0, skyDistance: 100, backgroundPolicy: 'sky' },
      { density: 0.1, heightDensity: 0.1, clearDistance: 50, skyDistance: 40, levels: 4, orderedStrength: 0.5, backgroundPolicy: 'sky' },
    ]
    const clearLinear: [number, number, number] = [0.15, 0.25, 0.35]
    let checks = 0
    for (const authored of cases) {
      const fog = fogOf(authored)
      const interval = orderedFogVisibleInterval(fog, null)
      expect(interval.isSky).toBe(true)
      expect(interval.length).toBe(Math.max(0, Math.max(fog.clearDistance, fog.skyDistance) - fog.clearDistance))
      for (const direction of directions) {
        const dirLen = Math.hypot(direction.x, direction.y, direction.z)
        const unit = { x: direction.x / dirLen, y: direction.y / dirLen, z: direction.z / dirLen }
        for (let cy = 0; cy < 4; cy++) {
          for (let cx = 0; cx < 4; cx++) {
            const threshold = orderedFogBayerThreshold({ x: cx, y: cy })
            for (const clearAlpha of [0, 1]) {
              const cpu = applyOrderedFogToBackground({
                clearRgb: clearLinear,
                clearAlpha,
                fog,
                camera: { x: 0, y: 6, z: 0 },
                direction: unit,
                threshold,
              })
              const glsl = glslMirrorBackgroundPixel({
                fog,
                clearLinear,
                clearAlpha,
                cameraY: 6,
                directionY: unit.y,
                threshold,
                effectiveStrength: fog.orderedStrength,
              })
              expect(glsl.coverage).toBeCloseTo(cpu.coverage, 9)
              expect(glsl.alpha).toBeCloseTo(cpu.alpha, 9)
              for (let i = 0; i < 3; i++) {
                expect(glsl.rgb[i]!).toBeCloseTo(cpu.rgb[i]!, 9)
              }
              checks++
            }
          }
        }
      }
    }
    expect(checks).toBe(4 * 3 * 16 * 2)
  })

  it('mirrors the screen-cell reconstruction including DPR and top-left flip', () => {
    const fog = fogOf({ density: 0.04, cellPx: 2, anchor: 'screen', backgroundPolicy: 'sky' })
    const pixelRatio = 2
    const logicalHeight = 120
    const deviceX = 16.5
    const deviceY = 240 - 12.5 // lower-left origin, logical y top-left = 12.5
    const cell = orderedFogScreenCell({
      logicalPixelX: deviceX / pixelRatio,
      logicalPixelYTopLeft: logicalHeight - deviceY / pixelRatio,
      cellPx: fog.cellPx,
      driftX: fog.driftX,
      driftY: fog.driftY,
      timeSeconds: 0,
    })
    expect(cell).toEqual({
      x: Math.floor((deviceX / pixelRatio) / 2) + ORDERED_FOG_CELL_PHASE.x,
      y: Math.floor((logicalHeight - deviceY / pixelRatio) / 2) + ORDERED_FOG_CELL_PHASE.y,
    })
    const threshold = orderedFogBayerThreshold(cell)
    const cpu = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog,
      camera: { x: 0, y: 0, z: 0 },
      direction: { x: 0, y: 0, z: -1 },
      threshold,
    })
    const glsl = glslMirrorBackgroundPixel({
      fog,
      clearLinear: [0, 0, 0],
      clearAlpha: 0,
      cameraY: 0,
      directionY: 0,
      threshold,
      effectiveStrength: fog.orderedStrength,
    })
    expect(glsl.coverage).toBeCloseTo(cpu.coverage, 9)
    expect(glsl.alpha).toBeCloseTo(cpu.alpha, 9)
  })

  it('mirrors world-anchored sky cells on the sky-distance camera-facing plane', () => {
    const fog = fogOf({
      density: 0.01,
      anchor: 'world',
      worldCellSize: 0.5,
      orderedStrength: 0.9,
      backgroundPolicy: 'sky',
    })
    const camera: OrderedFogVec3 = { x: 4, y: 6, z: -20 }
    const dir: OrderedFogVec3 = { x: 0, y: 0, z: 1 }
    // GLSL: skyWorld = cameraPosition + worldDir * skyDistance; normal = -worldDir
    const skyPoint: OrderedFogVec3 = {
      x: camera.x + dir.x * fog.skyDistance,
      y: camera.y + dir.y * fog.skyDistance,
      z: camera.z + dir.z * fog.skyDistance,
    }
    const normal: OrderedFogVec3 = { x: -dir.x, y: -dir.y, z: -dir.z }
    const projected = orderedFogWorldProjectedCoordinates(skyPoint, normal)
    expect(projected).toEqual({ x: skyPoint.x, y: skyPoint.y })
    const cell = orderedFogWorldCell({
      worldPosition: skyPoint,
      worldNormal: normal,
      worldCellSize: fog.worldCellSize,
      driftX: fog.driftX,
      driftY: fog.driftY,
      timeSeconds: 0,
    })
    const threshold = orderedFogBayerThreshold(cell)
    const cpu = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog,
      camera,
      direction: dir,
      threshold,
    })
    const glsl = glslMirrorBackgroundPixel({
      fog,
      clearLinear: [0, 0, 0],
      clearAlpha: 0,
      cameraY: camera.y,
      directionY: dir.y,
      threshold,
      effectiveStrength: fog.orderedStrength,
    })
    expect(glsl.coverage).toBeCloseTo(cpu.coverage, 9)
    expect(glsl.alpha).toBeCloseTo(cpu.alpha, 9)
    // World anchoring: translating the camera moves the sky point's cell.
    const shiftedCell = orderedFogWorldCell({
      worldPosition: { ...skyPoint, x: skyPoint.x + 1.5 },
      worldNormal: normal,
      worldCellSize: fog.worldCellSize,
    })
    expect(shiftedCell.x).not.toBe(cell.x)
  })

  it('is bit-identical on stationary repeat seeks and only drifts with explicit time', () => {
    const fog = fogOf({
      density: 0.008,
      heightDensity: 0.003,
      skyDistance: 180,
      driftX: 0,
      driftY: 0,
      backgroundPolicy: 'sky',
    })
    const sample = () => applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog,
      camera: { x: 0, y: 5, z: 0 },
      direction: { x: 0.2, y: 0.1, z: -0.97 },
      threshold: orderedFogBayerThreshold({ x: 5, y: 9 }),
    })
    const first = sample()
    expect(sample()).toEqual(first)
    expect(sample()).toEqual(first)

    const drifting = fogOf({
      density: 0.008,
      heightDensity: 0.003,
      skyDistance: 180,
      driftX: 2,
      driftY: -1,
      backgroundPolicy: 'sky',
    })
    const seek = (timeSeconds: number) => {
      const cell = orderedFogScreenCell({
        logicalPixelX: 40,
        logicalPixelYTopLeft: 20,
        cellPx: drifting.cellPx,
        driftX: drifting.driftX,
        driftY: drifting.driftY,
        timeSeconds,
      })
      return applyOrderedFogToBackground({
        clearRgb: [0, 0, 0],
        clearAlpha: 0,
        fog: drifting,
        camera: { x: 0, y: 5, z: 0 },
        direction: { x: 0.2, y: 0.1, z: -0.97 },
        threshold: orderedFogBayerThreshold(cell),
      })
    }
    const at120 = seek(120 / 24)
    expect(seek(120 / 24)).toEqual(at120)
    expect(seek(240 / 24)).not.toEqual(at120)
  })

  it('preserves the default clear policy and transparent-alpha contract exactly', () => {
    const clearFog = fogOf({ density: 0.05, backgroundPolicy: 'clear' })
    const result = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog: clearFog,
      camera: { x: 0, y: 0, z: 0 },
      direction: { x: 0, y: 0, z: -1 },
      threshold: 0.5,
    })
    expect(result.rgb).toEqual([0, 0, 0])
    expect(result.alpha).toBe(0)
    expect(result.premultiplied).toEqual([0, 0, 0])
    expect(result.coverage).toBe(0)
    expect(orderedFogVisibleInterval(clearFog, null).length).toBe(0)

    const skyFog = fogOf({
      density: 0.04,
      tint: [128, 128, 128],
      scattering: 1,
      backgroundPolicy: 'sky',
    })
    const transparent = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog: skyFog,
      camera: { x: 0, y: 0, z: 0 },
      direction: { x: 0, y: 0, z: -1 },
      threshold: 0.5,
    })
    expect(transparent.alpha).toBe(transparent.coverage)
    expect(transparent.coverage).toBeGreaterThan(0)
    expect(transparent.coverage).toBeLessThan(1)
    // Straight RGB on a transparent clear is the fog colour; premultiplied is fog*coverage.
    const fogColor = orderedFogUniformPack(skyFog).tint
    for (let i = 0; i < 3; i++) {
      expect(transparent.rgb[i]!).toBeCloseTo(fogColor[i]!, 9)
      expect(transparent.premultiplied[i]!).toBeCloseTo(fogColor[i]! * transparent.coverage, 9)
    }

    // Opaque clear keeps alpha 1 and over-composites fog on the clear RGB.
    const opaque = applyOrderedFogToBackground({
      clearRgb: [0.2, 0.4, 0.6],
      clearAlpha: 1,
      fog: skyFog,
      camera: { x: 0, y: 0, z: 0 },
      direction: { x: 0, y: 0, z: -1 },
      threshold: 0.5,
    })
    expect(opaque.alpha).toBe(1)
    for (let i = 0; i < 3; i++) {
      expect(opaque.rgb[i]!).toBeCloseTo(
        fogColor[i]! * opaque.coverage + [0.2, 0.4, 0.6][i]! * (1 - opaque.coverage),
        9,
      )
    }
    // Surface alphaPolicy never changes the sky over-composite contract.
    const coveragePolicy = applyOrderedFogToBackground({
      clearRgb: [0, 0, 0],
      clearAlpha: 0,
      fog: { ...skyFog, alphaPolicy: 'coverage' },
      camera: { x: 0, y: 0, z: 0 },
      direction: { x: 0, y: 0, z: -1 },
      threshold: 0.5,
    })
    expect(coveragePolicy).toEqual(transparent)
  })
})

describe('orderedFogBackground pass wiring (3.29)', () => {
  it('shares the R06 uniforms and gates visibility on uOrderedFogActive && sky policy', () => {
    const state = createDitheredLightingState()
    const pass = createOrderedFogBackgroundPass(state)
    const shared = [
      'uOrderedFogActive',
      'uOrderedFogTint',
      'uOrderedFogParamsA',
      'uOrderedFogParamsB',
      'uOrderedFogParamsC',
      'uOrderedFogDrift',
      'uOrderedFogAnchor',
      'uOrderedFogBackground',
      'uOrderedFogScreenHeight',
      'uOrderedFogPixelRatio',
      'uOrderedFogTime',
    ] as const
    for (const name of shared) {
      expect(pass.material.uniforms[name]).toBe((state as unknown as Record<string, unknown>)[name])
    }
    expect(pass.material.depthTest).toBe(false)
    expect(pass.material.depthWrite).toBe(false)
    expect(pass.material.blending).toBe(THREE.NoBlending)
    expect(pass.material.transparent).toBe(false)
    expect(pass.mesh.frustumCulled).toBe(false)
    expect(pass.mesh.matrixAutoUpdate).toBe(false)
    expect(pass.mesh.renderOrder).toBeLessThan(0)
    expect(pass.mesh.visible).toBe(false)

    const camera = new THREE.PerspectiveCamera(50, 1.5, 0.1, 100)
    camera.position.set(1, 3, -8)
    camera.lookAt(0, 0, 0)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    const clear = new THREE.Color(0.1, 0.2, 0.3)

    // Default / clear policy: zero GL work, mesh stays invisible.
    state.setOrderedFog({ density: 0.05, backgroundPolicy: 'clear' })
    expect(orderedFogBackgroundPassActive(state)).toBe(false)
    expect(pass.sync(camera, clear, 0)).toBe(false)
    expect(pass.mesh.visible).toBe(false)

    // Sky policy: pass-local frame uniforms follow the live camera and clear.
    state.setOrderedFog({ density: 0.05, backgroundPolicy: 'sky', skyDistance: 90 })
    state.setOrderedFogScreenHeight(64)
    state.setOrderedFogPixelRatio(2)
    state.setOrderedFogTime(3.5)
    expect(orderedFogBackgroundPassActive(state)).toBe(true)
    expect(pass.sync(camera, clear, 0.25)).toBe(true)
    expect(pass.mesh.visible).toBe(true)
    const uniforms = pass.material.uniforms
    expect(uniforms.uOrderedFogBackgroundClear!.value.toArray()).toEqual([0.1, 0.2, 0.3, 0.25])
    expect(uniforms.uOrderedFogBackgroundInvProjection!.value.elements).toEqual(
      camera.projectionMatrixInverse.elements,
    )
    expect(uniforms.uOrderedFogBackgroundCameraWorld!.value.elements).toEqual(
      camera.matrixWorld.elements,
    )
    expect(uniforms.uOrderedFogBackgroundCameraPosition!.value.toArray()).toEqual([1, 3, -8])
    expect(uniforms.uOrderedFogScreenHeight!.value).toBe(64)
    expect(uniforms.uOrderedFogPixelRatio!.value).toBe(2)
    expect(uniforms.uOrderedFogTime!.value).toBe(3.5)

    // Disabled fog record deactivates the pass again (no stale sky frame).
    state.setOrderedFog({ enabled: false, backgroundPolicy: 'sky' })
    expect(pass.sync(camera, clear, 0)).toBe(false)
    expect(pass.mesh.visible).toBe(false)
    pass.dispose()
    expect(pass.mesh.parent).toBeNull()
  })

  it('attaches to the host scene without adding document geometry and detaches on dispose', () => {
    const scene = new THREE.Scene()
    const documentScene = new DocumentScene()
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 100)
    camera.updateMatrixWorld(true)
    camera.updateProjectionMatrix()
    const clear = new THREE.Color(0, 0, 0)
    documentScene.setOrderedFogBackgroundScene(scene)
    const passMesh = scene.children.find((child) => child.name === 'OrderedFogBackgroundPass')
    expect(passMesh).toBeDefined()
    expect(documentScene.root.children).not.toContain(passMesh)
    expect(passMesh!.visible).toBe(false)
    expect(documentScene.syncOrderedFogBackground(camera, clear, 0)).toBe(false)

    // Committed sky record activates the pass through DocumentScene.sync.
    documentScene.sync(createProject({
      presentation: {
        orderedFog: {
          density: 0.01,
          heightDensity: 0.002,
          skyDistance: 150,
          backgroundPolicy: 'sky',
        },
      },
    }))
    expect(documentScene.syncOrderedFogBackground(camera, clear, 0)).toBe(true)
    expect(passMesh!.visible).toBe(true)
    expect(documentScene.partCount).toBe(0)

    // Clearing the fog record restores the flat clear path.
    documentScene.sync(createProject())
    expect(documentScene.syncOrderedFogBackground(camera, clear, 0)).toBe(false)
    expect(passMesh!.visible).toBe(false)

    documentScene.dispose()
    expect(scene.children).not.toContain(passMesh)
  })
})
