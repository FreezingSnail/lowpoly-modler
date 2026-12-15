/**
 * Paint panel + frigate harness (lowpoly-modler-nvk).
 *
 * Decodes a staged copy of the supplied Manta Frigate project (injected by
 * the runner as `window.__FRIGATE_SOURCE_B64__`; the original file is never
 * touched), mounts the real TextureCanvas beside a real DocumentScene WebGL
 * viewport, and exposes a bridge so the runner can drive the real DOM
 * controls at 1024x700: header target/channel, Reveal face's page, page
 * search, compact shared scope, contextual Make face paintable on a solid
 * frigate face, collapse/resize, and Color/Height switching while the 3D
 * comparison stays visible.
 */
import * as THREE from 'three'
import { useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import type { ProjectDocument } from '../../../src/editor/document'
import { EditorSession } from '../../../src/editor/session'
import {
  beginHeightStroke,
  createHeightSessionHandlers,
  type PaintSurfaceChannel,
} from '../../../src/paint/heightMap'
import { makeFacesPaintable } from '../../../src/paint/makePaintable'
import { createHeightSeedSessionHandlers } from '../../../src/paint/heightSeed'
import {
  createNormalMapSessionHandlers,
  referencedPartsForTexturePage,
} from '../../../src/paint/normalMap'
import { beginStroke, type StrokeTransaction } from '../../../src/paint/stroke'
import { decodeProjectArchive } from '../../../src/storage/projectArchive'
import { DocumentScene } from '../../../src/viewport/sceneObjects'
import TextureCanvas from '../../../src/ui/TextureCanvas'
import { isSolidFace } from '../../../src/ui/paintPanelModel'
import '../../../src/App.css'

declare global {
  interface Window {
    __FRIGATE_SOURCE_B64__?: string
    __paintPanel?: PaintPanelBridge
  }
}

interface TargetInfo {
  partId: string
  partName: string
  faceId: string
  textureId: string | null
}

interface PaintPanelBridge {
  session: EditorSession
  info: {
    partCount: number
    textureCount: number
    mapped: TargetInfo & { sharedCount: number; sharedNames: string[] }
    solid: TargetInfo | null
  }
  select: (partId: string, faceId: string | null) => void
  faceTextureId: (partId: string, faceId: string) => string | null
  lastTriangles: () => number
}

function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64)
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i)
  return bytes
}

function pickTargets(document: ProjectDocument): PaintPanelBridge['info'] {
  let mapped: PaintPanelBridge['info']['mapped'] | null = null
  for (const texture of document.textures) {
    const refs = referencedPartsForTexturePage(document, texture.id)
    if (refs.length > 1) {
      const part = document.parts.find((candidate) => candidate.id === refs[0]!.partId)!
      const face = part.mesh.faces.find((candidate) => candidate.textureId === texture.id)!
      mapped = {
        partId: part.id,
        partName: part.name,
        faceId: face.id,
        textureId: texture.id,
        sharedCount: refs.length,
        sharedNames: refs.map((ref) => ref.name),
      }
      break
    }
  }
  if (mapped === null) {
    for (const part of document.parts) {
      const face = part.mesh.faces.find((candidate) => candidate.textureId !== null)
      if (face !== undefined) {
        const refs = referencedPartsForTexturePage(document, face.textureId)
        mapped = {
          partId: part.id,
          partName: part.name,
          faceId: face.id,
          textureId: face.textureId,
          sharedCount: refs.length,
          sharedNames: refs.map((ref) => ref.name),
        }
        break
      }
    }
  }
  if (mapped === null) {
    throw new Error('frigate fixture has no mapped face')
  }
  let solid: TargetInfo | null = null
  for (const part of document.parts) {
    const face = part.mesh.faces.find((candidate) => candidate.textureId === null)
    if (face !== undefined) {
      solid = { partId: part.id, partName: part.name, faceId: face.id, textureId: null }
      break
    }
  }
  return {
    partCount: document.parts.length,
    textureCount: document.textures.length,
    mapped,
    solid,
  }
}

function Host(): React.JSX.Element {
  const initial = useMemo(() => {
    const sourceB64 = window.__FRIGATE_SOURCE_B64__
    if (sourceB64 === undefined || sourceB64.length === 0) {
      throw new Error('staged frigate source not injected')
    }
    const document0 = decodeProjectArchive(base64ToBytes(sourceB64))
    return { session: new EditorSession(document0), info: pickTargets(document0) }
  }, [])
  const { session, info } = initial
  const [doc, setDoc] = useState<ProjectDocument>(session.document)
  const [partId, setPartId] = useState<string | null>(info.mapped.partId)
  const [faceId, setFaceId] = useState<string | null>(info.mapped.faceId)
  const [channel, setChannel] = useState<PaintSurfaceChannel>('color')
  const [heightValue, setHeightValue] = useState(128)
  const [lit, setLit] = useState(false)
  const channelRef = useRef(channel)
  channelRef.current = channel
  const heightRef = useRef(heightValue)
  heightRef.current = heightValue
  const strokeRef = useRef<StrokeTransaction | ReturnType<typeof beginHeightStroke> | null>(null)
  const glHostRef = useRef<HTMLDivElement>(null)
  const glRef = useRef<{
    renderer: THREE.WebGLRenderer
    scene: THREE.Scene
    documentScene: DocumentScene
    camera: THREE.PerspectiveCamera
    width: number
    height: number
    triangles: number
  } | null>(null)

  useEffect(() => session.subscribe((next) => setDoc(next)), [session])

  useEffect(() => {
    window.__paintPanel = {
      session,
      info,
      select: (nextPartId, nextFaceId) => {
        setPartId(nextPartId)
        setFaceId(nextFaceId)
      },
      faceTextureId: (targetPartId, targetFaceId) => {
        const part = session.document.parts.find((candidate) => candidate.id === targetPartId)
        return part?.mesh.faces.find((candidate) => candidate.id === targetFaceId)?.textureId ?? null
      },
      lastTriangles: () => glRef.current?.triangles ?? 0,
    }
  }, [session, info])

  useEffect(() => {
    const host = glHostRef.current
    if (host === null) return
    const width = Math.max(16, host.clientWidth)
    const height = Math.max(16, host.clientHeight)
    const renderer = new THREE.WebGLRenderer({ antialias: false, preserveDrawingBuffer: true })
    renderer.setPixelRatio(1)
    renderer.setSize(width, height, false)
    renderer.setClearColor(new THREE.Color(24 / 255, 24 / 255, 28 / 255, 1))
    renderer.domElement.style.width = `${width}px`
    renderer.domElement.style.height = `${height}px`
    renderer.domElement.dataset.glCanvas = ''
    host.appendChild(renderer.domElement)
    const scene = new THREE.Scene()
    const documentScene = new DocumentScene({ ditheredLighting: false })
    scene.add(documentScene.root)
    const camera = new THREE.PerspectiveCamera(42, width / height, 0.1, 100000)
    camera.position.set(0, 0, 10)
    camera.lookAt(0, 0, 0)
    glRef.current = { renderer, scene, documentScene, camera, width, height, triangles: 0 }
    return () => {
      renderer.dispose()
      renderer.domElement.remove()
      glRef.current = null
    }
  }, [])

  useEffect(() => {
    const gl = glRef.current
    if (gl === null) return
    gl.documentScene.sync(doc)
    gl.documentScene.setContinuousLightingEnabled(lit)
    const box = new THREE.Box3().setFromObject(gl.documentScene.root)
    if (!box.isEmpty()) {
      const sphere = box.getBoundingSphere(new THREE.Sphere())
      const distance = Math.max(sphere.radius * 2.4, 1)
      gl.camera.position.set(
        sphere.center.x + distance * 0.55,
        sphere.center.y + distance * 0.45,
        sphere.center.z + distance,
      )
      gl.camera.lookAt(sphere.center)
      gl.camera.updateMatrixWorld(true)
    }
    gl.documentScene.setLightingFrame(gl.camera, gl.height)
    gl.renderer.render(gl.scene, gl.camera)
    gl.triangles = gl.renderer.info.render.triangles
    document.body.dataset.glReady = 'true'
  }, [doc, lit])

  const canMake =
    partId !== null && faceId !== null && isSolidFace(doc, partId, faceId)
  const handleMakePaintable = (): void => {
    if (partId === null || faceId === null) return
    const result = makeFacesPaintable(session.document, partId, [faceId])
    if (result.ok) session.apply(() => result.document)
  }

  const normalHandlers = createNormalMapSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))
  const heightHandlers = createHeightSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))
  const seedHandlers = createHeightSeedSessionHandlers(session, () => ({
    hiddenPartIds: new Set<string>(),
    lockedPartIds: new Set<string>(),
  }))

  return (
    <div
      data-harness-root=""
      style={{ position: 'relative', width: '100vw', height: '100vh', overflow: 'hidden' }}
    >
      <div
        ref={glHostRef}
        data-gl-host=""
        style={{ position: 'absolute', inset: 0 }}
      />
      <TextureCanvas
        document={doc}
        partId={partId}
        selectedFaceId={faceId}
        tool="pencil"
        onPaintStart={(sample) => {
          strokeRef.current =
            channelRef.current === 'height'
              ? beginHeightStroke(session, { tool: 'pencil', value: heightRef.current })
              : beginStroke(session, { tool: 'pencil', color: [110, 80, 190, 255] })
          strokeRef.current.addSample(sample)
        }}
        onPaintSample={(sample) => strokeRef.current?.addSample(sample)}
        onPaintEnd={() => {
          strokeRef.current?.commit()
          strokeRef.current = null
        }}
        onPaintCancel={() => {
          strokeRef.current?.cancel()
          strokeRef.current = null
        }}
        {...normalHandlers}
        {...heightHandlers}
        {...seedHandlers}
        onMakeFacePaintable={handleMakePaintable}
        canMakeFacePaintable={canMake}
        surfaceChannel={channel}
        onSurfaceChannelChange={setChannel}
        heightValue={heightValue}
        onHeightValueChange={setHeightValue}
        normalMapRevision={session.revision}
        normalMapGeneration={session.generation}
        normalLitPreview={lit}
        onNormalLitPreviewChange={setLit}
      />
    </div>
  )
}

const rootElement = document.getElementById('root')
if (rootElement === null) {
  throw new Error('missing #root')
}
createRoot(rootElement).render(<Host />)
document.body.dataset.harnessMounted = 'true'
