/**
 * Shared test support for `render_scene` previewBatch tests covering
 * simplify-parts and bulk-edit-parts (lowpoly-modler-4m0.8).
 *
 * This is a deterministic capture stub for the WebGL renderer: it records
 * the rendered scene graph (part ids, world matrices, positions, vertex
 * colors, UVs and mapped-material flags) and returns deterministic pixels.
 * It exercises the real live API, planner, render scene builder and PNG
 * encoder without opening a GPU context.
 */
import { vi } from 'vitest'
import * as THREE from 'three'

export const PREVIEW_FIXED_CAMERA = {
  position: { x: 8, y: 6, z: 10 },
  target: { x: 0, y: 1, z: 0 },
  fovDegrees: 42,
}

export class PreviewCaptureRenderer {
  outputColorSpace = ''
  signature = 0
  renders = 0
  last = {
    partIds: [] as string[],
    matrices: new Map<string, number[]>(),
    vertexCounts: new Map<string, number>(),
    colors: new Map<string, string>(),
    mapped: new Map<string, boolean>(),
    uvCounts: new Map<string, number>(),
  }

  setPixelRatio(): void {}
  setSize(): void {}
  setClearColor(): void {}
  setRenderTarget(): void {}
  clear(): void {}
  render(scene: THREE.Scene): void {
    this.renders += 1
    scene.updateMatrixWorld(true)
    let hash = 2166136261 >>> 0
    const mix = (value: number): void => {
      const rounded = Number.isFinite(value) ? Math.round(value * 1000) : 0
      hash = Math.imul(hash ^ (rounded & 0xffff), 16777619) >>> 0
    }
    const partIds: string[] = []
    const matrices = new Map<string, number[]>()
    const vertexCounts = new Map<string, number>()
    const colors = new Map<string, string>()
    const mapped = new Map<string, boolean>()
    const uvCounts = new Map<string, number>()
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh) || typeof object.userData.partId !== 'string') {
        return
      }
      const partId = object.userData.partId
      partIds.push(partId)
      const matrix = [...object.matrixWorld.elements]
      matrices.set(partId, matrix)
      for (const char of partId) mix(char.charCodeAt(0))
      for (const element of matrix) mix(element)
      const positions = object.geometry.getAttribute('position') as THREE.BufferAttribute | undefined
      const count = positions?.count ?? 0
      vertexCounts.set(partId, count)
      if (positions !== undefined) {
        for (let index = 0; index < positions.count; index += 1) {
          mix(positions.getX(index))
          mix(positions.getY(index))
          mix(positions.getZ(index))
        }
      }
      const uv = object.geometry.getAttribute('uv') as THREE.BufferAttribute | undefined
      uvCounts.set(partId, uv?.count ?? 0)
      if (uv !== undefined) {
        for (let index = 0; index < uv.count; index += 1) {
          mix(uv.getX(index))
          mix(uv.getY(index))
        }
      }
      const materials = Array.isArray(object.material) ? object.material : [object.material]
      let colorKey = ''
      let isMapped = false
      for (const candidate of materials) {
        const shader = candidate as THREE.ShaderMaterial
        const color = shader.uniforms?.uColor?.value as THREE.Color | undefined
        if (color !== undefined) {
          const rgb = [color.r, color.g, color.b].map((channel) =>
            Math.round(channel * 255),
          )
          colorKey += rgb.join(',')
          for (const channel of rgb) mix(channel)
        }
        const material = candidate as THREE.MeshBasicMaterial & {
          uniforms?: Record<string, { value?: unknown }>
        }
        if (
          material.map !== null
          && material.map !== undefined
          || material.uniforms?.uMap?.value !== null && material.uniforms?.uMap?.value !== undefined
          || material.uniforms?.uTexture?.value !== null && material.uniforms?.uTexture?.value !== undefined
        ) {
          isMapped = true
          mix(1)
        }
      }
      colors.set(partId, colorKey)
      mapped.set(partId, isMapped)
    })
    this.signature = hash
    this.last = { partIds, matrices, vertexCounts, colors, mapped, uvCounts }
  }

  readRenderTargetPixels(
    _target: unknown,
    _x: number,
    _y: number,
    width: number,
    height: number,
    out: Uint8Array,
  ): void {
    for (let pixel = 0; pixel < width * height; pixel += 1) {
      const offset = pixel * 4
      out[offset] = this.signature & 0xff
      out[offset + 1] = (this.signature >>> 8) & 0xff
      out[offset + 2] = (this.signature >>> 16) & 0xff
      out[offset + 3] = 255
    }
  }

  dispose(): void {}
  forceContextLoss(): void {}
}

export function stubPreviewCanvas(): void {
  vi.stubGlobal('document', { createElement: () => ({}) })
}

export function previewRenderRequest(
  commands: unknown[],
  baseRevision = 0,
  over: Record<string, unknown> = {},
) {
  return {
    baseRevision,
    width: 64,
    height: 64,
    camera: PREVIEW_FIXED_CAMERA,
    previewBatch: { dslVersion: 1, baseRevision, commands },
    ...over,
  }
}
