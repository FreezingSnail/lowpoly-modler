import { describe, expect, it } from 'vitest'
import * as THREE from 'three'
import { createPart, createProject } from '../editor/document'
import { createBoxMesh } from '../editor/primitives'
import {
  createDitheredLightingMaterial,
  createDitheredLightingState,
} from './ditheredLighting'
import { DocumentScene } from './sceneObjects'
import {
  createVertexSnapState,
  isValidVertexSnapAspect,
  snapNdcToVirtualGrid,
  VERTEX_SNAP_GRID_LINES,
  VERTEX_SNAP_SHADER_MARKER,
  vertexSnapGrid,
} from './vertexSnap'

describe('virtual grid geometry', () => {
  it('uses 240 vertical lines and derives width from the aspect', () => {
    expect(VERTEX_SNAP_GRID_LINES).toBe(240)
    expect(vertexSnapGrid(1)).toEqual({ width: 240, height: 240 })
    expect(vertexSnapGrid(16 / 9)).toEqual({ width: 427, height: 240 })
    expect(vertexSnapGrid(0.5)).toEqual({ width: 120, height: 240 })
  })

  it('guards a non-positive or non-finite aspect', () => {
    expect(vertexSnapGrid(0)).toEqual({ width: 240, height: 240 })
    expect(vertexSnapGrid(Number.NaN)).toEqual({ width: 240, height: 240 })
    expect(isValidVertexSnapAspect(0)).toBe(false)
    expect(isValidVertexSnapAspect(Number.POSITIVE_INFINITY)).toBe(false)
  })

  it('leaves grid height fixed so device pixel ratio never enters', () => {
    const portrait = vertexSnapGrid(0.75)
    const landscape = vertexSnapGrid(1.5)
    expect(portrait.height).toBe(240)
    expect(landscape.height).toBe(240)
  })
})

describe('projected vertex snapping', () => {
  it('rounds NDC to the nearest cell centre', () => {
    const centre = snapNdcToVirtualGrid(0, 0, 1)!
    expect(centre.x).toBeCloseTo(1 / 240, 12)
    expect(centre.y).toBeCloseTo(1 / 240, 12)

    const left = snapNdcToVirtualGrid(-1, 1, 1)!
    expect(left.x).toBeCloseTo(-1 + 1 / 240, 12)
    expect(left.y).toBeCloseTo(1 - 1 / 240, 12)
  })

  it('gives the same pose the same result for the same camera aspect', () => {
    const first = snapNdcToVirtualGrid(0.137, -0.421, 16 / 9, 240)
    const second = snapNdcToVirtualGrid(0.137, -0.421, 16 / 9, 240)
    expect(first).toEqual(second)
  })

  it('changes only horizontal density with a wider viewport', () => {
    const square = snapNdcToVirtualGrid(0.25, 0.25, 1)!
    const wide = snapNdcToVirtualGrid(0.25, 0.25, 2)!
    expect(square.y).toBe(wide.y)
    expect(square.x).not.toBe(wide.x)
  })

  it('rejects behind-camera or non-finite projections', () => {
    expect(snapNdcToVirtualGrid(Number.NaN, 0, 1)).toBeNull()
    expect(snapNdcToVirtualGrid(0, Number.POSITIVE_INFINITY, 1)).toBeNull()
    expect(snapNdcToVirtualGrid(2_000_000, 0, 1)).toBeNull()
  })
})

describe('shared vertex snap uniforms', () => {
  it('drives solid and textured materials from one state', () => {
    const snap = createVertexSnapState(false, 16 / 9)
    const lighting = createDitheredLightingState(true)
    const texture = new THREE.DataTexture(
      Uint8Array.of(255, 255, 255, 255),
      4,
      4,
      THREE.RGBAFormat,
    )
    const solid = createDitheredLightingMaterial({
      name: 'solid',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture: null,
      lighting,
      vertexSnap: snap,
    })
    const textured = createDitheredLightingMaterial({
      name: 'textured',
      color: new THREE.Color(1, 1, 1),
      opacity: 1,
      transparent: false,
      texture,
      lighting,
      vertexSnap: snap,
    })

    expect(solid.vertexShader).toContain(VERTEX_SNAP_SHADER_MARKER)
    expect(textured.vertexShader).toContain(VERTEX_SNAP_SHADER_MARKER)
    expect(solid.vertexShader).not.toContain('gl_FragCoord')
    expect(solid.uniforms.uVertexSnapEnabled).toBe(
      textured.uniforms.uVertexSnapEnabled,
    )
    expect(solid.uniforms.uVertexSnapAspect).toBe(
      textured.uniforms.uVertexSnapAspect,
    )

    snap.setEnabled(true)
    snap.setAspect(2)
    expect(solid.uniforms.uVertexSnapEnabled.value).toBe(1)
    expect(textured.uniforms.uVertexSnapAspect.value).toBe(2)

    lighting.setEnabled(false)
    expect(solid.uniforms.uVertexSnapEnabled.value).toBe(1)

    snap.setAspect(0)
    expect(textured.uniforms.uVertexSnapAspect.value).toBe(2)
  })
})

describe('DocumentScene vertex snap state', () => {
  it('toggles and resizes materials without rebuilding the part', () => {
    const scene = new DocumentScene({
      ditheredLighting: true,
      vertexSnap: false,
      vertexSnapAspect: 16 / 9,
    })
    const part = createPart({
      id: 'part-box',
      name: 'Box',
      mesh: createBoxMesh({ idPrefix: 'part-box' }),
    })

    scene.sync(createProject({ parts: [part] }))
    const partObject = scene.getPartObject(part.id)!
    const material = partObject.materials[0] as THREE.ShaderMaterial

    expect(material.uniforms.uVertexSnapEnabled.value).toBe(0)
    expect(material.uniforms.uVertexSnapAspect.value).toBeCloseTo(16 / 9)
    expect(material.uniforms.uVertexSnapGridLines.value).toBe(240)

    scene.setVertexSnapEnabled(true)
    scene.setVertexSnapAspect(1.5)
    expect(material.uniforms.uVertexSnapEnabled.value).toBe(1)
    expect(material.uniforms.uVertexSnapAspect.value).toBe(1.5)
    expect(scene.getPartObject(part.id)).toBe(partObject)

    scene.setVertexSnapEnabled(false)
    expect(material.uniforms.uVertexSnapEnabled.value).toBe(0)

    scene.dispose()
  })
})
