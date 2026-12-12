import type { EditorSession } from '../editor/session'
import type { LiveEditorApi } from './liveEditorApi'
import modelingExamples from '../../src-tauri/crates/modler-mcp/fixtures/modeling-examples.json'

/**
 * B02 end-to-end modeling recipe: drives a disposable blank project
 * through the published modeling examples (stable ids) plus a static
 * marker, captures two physical-camera views, a native snapshot and
 * an animated GLB. Refuses to run on a dirty or non-blank project so
 * a personal project can never be replaced by the recipe.
 */

export type RecipeEventRecorder = (event: Record<string, unknown>) => void

export interface RecipeSpatialSample {
  worldPivot: { x: number; y: number; z: number }
  basis: {
    x: { x: number; y: number; z: number } | null
    y: { x: number; y: number; z: number } | null
    z: { x: number; y: number; z: number } | null
  }
}

export interface RecipeFacePaint {
  texture: { textureId: string; slot: number | null } | null
  paintBounds: unknown
}

export interface RecipeRenderView {
  png: string
  camera?: { position: { x: number; y: number; z: number } }
  viewMatrix: number[]
}

export interface MeridianRecipeOutcome {
  facePaint: RecipeFacePaint
  spatialForearmFrame0: RecipeSpatialSample
  spatialForearmFrame12: RecipeSpatialSample
  spatialMarkerFrame0: RecipeSpatialSample
  spatialMarkerFrame12: RecipeSpatialSample
  viewA: RecipeRenderView
  viewB: RecipeRenderView
  markerDepth: number
  drumDepth: number
  snapshotBytes: Uint8Array
  glbBytes: Uint8Array
}

function byteLength(value: unknown): number {
  if (value === undefined) return 0
  return new TextEncoder().encode(JSON.stringify(value)).length
}

function decodeBase64(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

/** Refuse unless the session is a blank, untouched project. */
export function assertRecipeSessionBlank(session: EditorSession): void {
  const document = session.document
  if (
    session.revision !== 0 ||
    document.parts.length > 0 ||
    document.groups.length > 0 ||
    document.clips.length > 0
  ) {
    throw new Error(
      'refusing to run the B02 recipe on a dirty or non-blank project; open a disposable blank project first',
    )
  }
}

function exampleCommands(name: string): unknown[] {
  const registry = modelingExamples as unknown as {
    examples: Array<{ name: string; commands: unknown[] }>
  }
  const example = registry.examples.find((candidate) => candidate.name === name)
  if (!example) throw new Error(`modeling example ${name} is not in the registry`)
  return example.commands
}

export async function runMeridianRecipe(
  api: Pick<
    LiveEditorApi,
    'execute' | 'inspectDetails' | 'renderScene' | 'exportScene' | 'snapshotProject'
  >,
  session: EditorSession,
  record: RecipeEventRecorder = () => {},
): Promise<MeridianRecipeOutcome> {
  assertRecipeSessionBlank(session)
  const recipeStartedAt = performance.now()
  const roundMs = (value: number) => Math.round(value * 1000) / 1000

  async function timed<T>(
    tool: string,
    request: unknown,
    run: () => Promise<T> | T,
  ): Promise<T> {
    const started = performance.now()
    const baseRevision = session.revision
    try {
      const result = await run()
      record({
        tool,
        baseRevision,
        revision: session.revision,
        requestBytes: byteLength(request),
        responseBytes: byteLength(result),
        elapsedMs: roundMs(Math.max(0, performance.now() - started)),
        offsetMs: roundMs(Math.max(0, started - recipeStartedAt)),
        errorCode: null,
      })
      return result
    } catch (cause) {
      const code =
        typeof (cause as { code?: unknown })?.code === 'string'
          ? (cause as { code: string }).code
          : 'error'
      record({
        tool,
        baseRevision,
        revision: session.revision,
        requestBytes: byteLength(request),
        responseBytes: 0,
        elapsedMs: roundMs(Math.max(0, performance.now() - started)),
        offsetMs: roundMs(Math.max(0, started - recipeStartedAt)),
        errorCode: /^[a-z][a-z0-9-]*$/.test(code) ? code : 'error',
      })
      throw cause
    }
  }

  async function execute(commands: unknown[]): Promise<void> {
    const batch = { dslVersion: 1, baseRevision: session.revision, commands }
    const result = await timed('apply_edits', batch, () => api.execute(batch))
    if (!result.ok) {
      throw new Error(`recipe batch rejected: ${result.code}`)
    }
  }

  await execute(exampleCommands('rotate-child-group'))
  await execute(exampleCommands('paint-cylinder-side'))
  await execute([
    {
      type: 'add-part',
      partId: 'example-marker',
      primitive: 'pyramid',
      name: 'Example marker',
      position: { x: 2.5, y: 0.5, z: 3 },
    },
  ])

  const revision = session.revision
  const spatial = async (
    nodeId: string,
    frame: number,
  ): Promise<RecipeSpatialSample> =>
    (await timed(
      'inspect_scene',
      { query: { kind: 'spatial', nodeId, clipId: 'example-spin', frame } },
      () =>
        api.inspectDetails({
          kind: 'spatial',
          nodeId,
          clipId: 'example-spin',
          frame,
        }),
    )) as unknown as RecipeSpatialSample

  const spatialForearmFrame0 = await spatial('example-forearm', 0)
  const spatialForearmFrame12 = await spatial('example-forearm', 12)
  const spatialMarkerFrame0 = await spatial('example-marker', 0)
  const spatialMarkerFrame12 = await spatial('example-marker', 12)

  const facePaint = (await timed(
    'inspect_scene',
    { query: { kind: 'face-paint', faceRef: { partId: 'example-drum', name: 'side-0' } } },
    () =>
      api.inspectDetails({
        kind: 'face-paint',
        faceRef: { partId: 'example-drum', name: 'side-0' },
      }),
  )) as unknown as RecipeFacePaint

  const render = async (yawDegrees: number): Promise<RecipeRenderView> => {
    const request = {
      baseRevision: revision,
      cameraMode: 'physical',
      yawDegrees,
      tiltDegrees: -20,
      width: 128,
      height: 128,
    }
    const result = await timed('render_scene', request, () =>
      api.renderScene(request),
    )
    return result as unknown as RecipeRenderView
  }
  const viewA = await render(0)
  const viewB = await render(45)

  const viewDepth = (point: { x: number; y: number; z: number }): number => {
    const m = viewA.viewMatrix
    const viewZ = m[2] * point.x + m[6] * point.y + m[10] * point.z + m[14]
    return -viewZ
  }
  const markerDepth = viewDepth({ x: 2.5, y: 0.5, z: 3 })
  const drumDepth = viewDepth({ x: 0, y: 0.5, z: 0 })

  const exported = (await timed(
    'export_scene',
    { baseRevision: revision },
    () => api.exportScene({ baseRevision: revision }),
  )) as unknown as { glb: string }
  const snapshot = (await timed(
    'snapshot_project',
    { baseRevision: revision },
    () => api.snapshotProject({ baseRevision: revision }),
  )) as unknown as { bytes: string }

  return {
    facePaint,
    spatialForearmFrame0,
    spatialForearmFrame12,
    spatialMarkerFrame0,
    spatialMarkerFrame12,
    viewA,
    viewB,
    markerDepth,
    drumDepth,
    snapshotBytes: decodeBase64(snapshot.bytes),
    glbBytes: decodeBase64(exported.glb),
  }
}
