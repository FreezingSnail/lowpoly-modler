/**
 * I0 shared cinematic shot fixture (`lowpoly-modler-5pss.7.1`).
 *
 * Deterministic, disposable, synthetic generator. It builds a native
 * `ProjectDocument` plus a legacy 24 fps blockout clip, the 34-second
 * storyboard, rational output-clock schedules, shot-occupancy *targets*,
 * legacy defaults, pinned host-version declarations, performance budgets,
 * a static geometry baseline, and an explicit unsupported-behavior list.
 *
 * Nothing here reads a live editor project, captures a scene, renders, or
 * exports. Performance budgets are recorded targets to qualify later; no
 * frame-time or pixel measurement is claimed by this module. Occupancy
 * fractions in the storyboard are planned targets for later measured
 * review (`visiblePixelTargets` style checks), not measured values.
 *
 * Coordinates are metres, +Y up, machine/craft fronts toward local +Z
 * (the craft group is yawed 180 degrees in world space so its nose faces
 * the machine while it travels toward it). All node ids are stable across
 * calls and across the dressed/plain variants for retained features.
 * Semantic identity is carried in validated node `extras`
 * (`modlerCinematic`, the shape proposed in agents.md A1) and mirrored in
 * the returned registry so consumers need not parse extras to find nodes.
 */
import {
  createGroup,
  createPart,
  createProject,
  DEFAULT_TEXTURE_PAGE_SIZE,
  DOCUMENT_VERSION,
  type Face,
  type GroupRecord,
  type JsonRecord,
  type MaterialRecord,
  type Mesh,
  type PartRecord,
  type ProjectDocument,
  type Quaternion,
  type Rgba,
  type Transform,
  type Vec3,
} from './document'
import { ANIMATION_FPS, type AnimationClip, type PoseKey } from './animationTypes'
import { createPrimitivePart, type PrimitiveKind } from './primitives'

/** Fixture schema version recorded on every semantic extras record. */
export const CINEMATIC_FIXTURE_SCHEMA_VERSION = 1
/** Project id of the disposable fixture document. */
export const CINEMATIC_FIXTURE_PROJECT_ID = 'project-cinematic-i0'
/** Clip id of the legacy blockout flight (24 fps authored time base). */
export const CINEMATIC_FIXTURE_CLIP_ID = 'cinematic-i0-flight'
/** Total storyboard duration in seconds (half-open [0, 34)). */
export const CINEMATIC_DURATION_SECONDS = 34
/** Output rates whose sample schedules I0 pins (authored clip stays 24). */
export const CINEMATIC_OUTPUT_FPS = [24, 60] as const
export type CinematicOutputFps = (typeof CINEMATIC_OUTPUT_FPS)[number]
export type CinematicFixtureVariant = 'dressed' | 'plain'

/** Exact rational number, numerator/denominator, denominator > 0. */
export interface CinematicRational {
  readonly numerator: number
  readonly denominator: number
}

function rational(numerator: number, denominator = 1): CinematicRational {
  return { numerator, denominator }
}

/** Number of half-open output samples for a whole-second duration. */
export function cinematicOutputSampleCount(
  fps: CinematicOutputFps,
  durationSeconds: number = CINEMATIC_DURATION_SECONDS,
): number {
  if (!Number.isSafeInteger(durationSeconds) || durationSeconds <= 0) {
    throw new Error(`durationSeconds must be a positive integer; got ${durationSeconds}`)
  }
  return fps * durationSeconds
}

/** Stable id for one emitted (half-open) output sample. */
export function cinematicOutputSampleId(fps: CinematicOutputFps, index: number): string {
  const count = cinematicOutputSampleCount(fps)
  if (!Number.isSafeInteger(index) || index < 0 || index >= count) {
    throw new Error(
      `output sample index ${index} outside half-open range 0-${count - 1} at ${fps} fps`,
    )
  }
  return `cin-sample-${String(index).padStart(5, '0')}@${fps}fps`
}

/** Stable id for the terminal pose at exactly t = duration (not emitted). */
export function cinematicTerminalSampleId(fps: CinematicOutputFps): string {
  const count = cinematicOutputSampleCount(fps)
  return `cin-sample-${String(count).padStart(5, '0')}@${fps}fps-terminal`
}

/** One storyboard beat: a half-open source-time interval plus planned shots. */
export interface CinematicBeat {
  readonly id: string
  readonly name: string
  readonly startSeconds: CinematicRational
  readonly endSeconds: CinematicRational
  /** First authored frame at the legacy 24 fps rate (start * 24). */
  readonly startFrame24: number
  /** Exclusive end frame at 24 fps (end * 24). */
  readonly endFrame24Exclusive: number
  readonly cameraId: string
  readonly subjectSemanticIds: readonly string[]
  readonly evidence: readonly string[]
  /** Planned frame-occupancy targets (fractions), NOT measurements. */
  readonly occupancyTargets: readonly CinematicOccupancyTarget[]
}

export interface CinematicOccupancyTarget {
  readonly semanticId: string
  readonly minFraction: number
  readonly maxFraction: number
  readonly basis: 'planned-target-not-measured'
}

const OCC = (
  semanticId: string,
  minFraction: number,
  maxFraction: number,
): CinematicOccupancyTarget => ({
  semanticId,
  minFraction,
  maxFraction,
  basis: 'planned-target-not-measured',
})

const BEAT_SPECS: ReadonlyArray<{
  name: string
  start: number
  end: number
  cameraId: string
  subjects: readonly string[]
  evidence: readonly string[]
  occupancy: readonly CinematicOccupancyTarget[]
}> = [
  {
    name: 'Approach in darkness',
    start: 0, end: 3, cameraId: 'shot-wide',
    subjects: ['machine-hull', 'craft-hull'],
    evidence: ['no survey contribution', 'dormant eye', 'no unintended bright background'],
    occupancy: [OCC('machine-hull', 0.05, 0.2), OCC('craft-hull', 0, 0.03)],
  },
  {
    name: 'Craft enters from the side',
    start: 3, end: 6, cameraId: 'shot-side-entry',
    subjects: ['craft-hull', 'machine-hull'],
    evidence: ['subject enters from outside frame', 'silhouette separates', 'full hull still concealed'],
    occupancy: [OCC('craft-hull', 0.02, 0.08), OCC('machine-hull', 0.2, 0.4)],
  },
  {
    name: 'Blend to shoulder chase at fractured bow',
    start: 6, end: 10, cameraId: 'shot-chase',
    subjects: ['craft-hull', 'stepped-bow', 'machine-hull'],
    evidence: [
      'continuous heading and horizon',
      'engines face aft during powered travel',
      'debris clears path (no debris geometry in I0; stepped bow is the path anchor)',
    ],
    occupancy: [OCC('craft-hull', 0.15, 0.3), OCC('stepped-bow', 0.03, 0.12), OCC('machine-hull', 0.25, 0.45)],
  },
  {
    name: 'Scan hull toward port',
    start: 10, end: 15, cameraId: 'shot-scan',
    subjects: ['craft-pod', 'stepped-bow', 'panel-flat', 'panel-angled', 'bolt-inset'],
    evidence: [
      'light follows lens (future parented spot; pod is geometry only in I0)',
      'stepped ribs occlude shaft (geometry anchor; no shadow caster in I0)',
      'both panel normals read differently',
      'two motors power down (engine hardware present; no property tracks in I0)',
    ],
    occupancy: [
      OCC('stepped-bow', 0.05, 0.15),
      OCC('panel-flat', 0.03, 0.12),
      OCC('panel-angled', 0.03, 0.12),
      OCC('craft-pod', 0.01, 0.05),
    ],
  },
  {
    name: 'Slow beside aperture',
    start: 15, end: 19, cameraId: 'shot-chase',
    subjects: ['aperture-opening', 'opening-bridge', 'craft-hull'],
    evidence: [
      'speed falls without upward slide (blockout keys)',
      'spotlight glances across textured machinery (future R03; cavity walls are the anchor)',
    ],
    occupancy: [OCC('aperture-opening', 0.1, 0.25), OCC('opening-bridge', 0.01, 0.05), OCC('craft-hull', 0.1, 0.25)],
  },
  {
    name: 'Relay startup',
    start: 19, end: 22, cameraId: 'shot-relay',
    subjects: ['relay-group-01', 'relay-group-09', 'amber-strip'],
    evidence: ['nine groups flicker with stagger (registry order is the stagger; no emissive tracks in I0)', 'settle on and hold'],
    occupancy: [OCC('relay-group-05', 0.1, 0.3), OCC('amber-strip', 0.02, 0.08)],
  },
  {
    name: 'Core awakens',
    start: 22, end: 25, cameraId: 'shot-eye',
    subjects: ['eye-core', 'eye-outer', 'eye-circuit'],
    evidence: ['black to faint blue (future material track; I0 rest state is dormant black)', 'circuitry visible', 'restrained pulse at arrival'],
    occupancy: [OCC('eye-outer', 0.08, 0.25), OCC('eye-core', 0.02, 0.08)],
  },
  {
    name: 'Pull away',
    start: 25, end: 31, cameraId: 'shot-wide',
    subjects: ['machine-hull', 'craft-hull', 'dust-bank-near', 'dust-bank-far', 'foreground-silhouette'],
    evidence: ['full scale emerges', 'foreground dust separates (two depth-separated banks)', 'controlled increase in environmental light (future R02; no cue in I0)'],
    occupancy: [
      OCC('machine-hull', 0.4, 0.7),
      OCC('craft-hull', 0.03, 0.1),
      OCC('dust-bank-near', 0.05, 0.2),
      OCC('dust-bank-far', 0.05, 0.2),
    ],
  },
  {
    name: 'Final hold',
    start: 31, end: 34, cameraId: 'shot-wide',
    subjects: ['machine-hull', 'amber-strip', 'relay-group-09'],
    evidence: ['no accidental reset', 'amber remains lit (rest state; no shutoff track in I0)', 'stable dither and measured final framing (later gates)'],
    occupancy: [OCC('machine-hull', 0.45, 0.75), OCC('amber-strip', 0.01, 0.06), OCC('craft-hull', 0.02, 0.08)],
  },
]

/** The nine-beat storyboard (fresh objects on every call). */
export function createCinematicStoryboard(): CinematicBeat[] {
  return BEAT_SPECS.map((beat, index) => ({
    id: `beat-${String(index + 1).padStart(2, '0')}`,
    name: beat.name,
    startSeconds: rational(beat.start),
    endSeconds: rational(beat.end),
    startFrame24: beat.start * ANIMATION_FPS,
    endFrame24Exclusive: beat.end * ANIMATION_FPS,
    cameraId: beat.cameraId,
    subjectSemanticIds: [...beat.subjects],
    evidence: [...beat.evidence],
    occupancyTargets: beat.occupancy.map((target) => ({ ...target })),
  }))
}

/** Beat containing an output sample under the half-open convention. */
export function cinematicBeatForOutputSample(
  fps: CinematicOutputFps,
  index: number,
  storyboard: readonly CinematicBeat[] = createCinematicStoryboard(),
): CinematicBeat {
  cinematicOutputSampleId(fps, index) // range-checks with a stable message
  const timeSeconds = index / fps
  const beat = storyboard.find(
    (candidate) =>
      timeSeconds >= candidate.startSeconds.numerator / candidate.startSeconds.denominator &&
      timeSeconds < candidate.endSeconds.numerator / candidate.endSeconds.denominator,
  )
  if (beat === undefined) {
    throw new Error(`no beat contains sample ${index} at ${fps} fps`)
  }
  return beat
}

export interface CinematicOutputClock {
  readonly fps: CinematicOutputFps
  readonly sampleCount: number
  readonly durationSeconds: CinematicRational
  readonly firstSampleId: string
  readonly lastSampleId: string
  /** Terminal pose at t = 34s; evaluated independently, never emitted. */
  readonly terminalSampleId: string
  readonly terminalFrameAtRate: number
}

export function createCinematicOutputClocks(): CinematicOutputClock[] {
  return CINEMATIC_OUTPUT_FPS.map((fps) => {
    const count = cinematicOutputSampleCount(fps)
    return {
      fps,
      sampleCount: count,
      durationSeconds: rational(CINEMATIC_DURATION_SECONDS),
      firstSampleId: cinematicOutputSampleId(fps, 0),
      lastSampleId: cinematicOutputSampleId(fps, count - 1),
      terminalSampleId: cinematicTerminalSampleId(fps),
      terminalFrameAtRate: count,
    }
  })
}

/** Semantic role recorded in node extras and the registry. */
export interface CinematicSemanticEntry {
  readonly semanticId: string
  readonly nodeId: string
  /** Present only for the decal, which lives on one curved-panel face. */
  readonly faceId?: string
  readonly role: string
  /** `layered` entries exist only in the dressed variant. */
  readonly layer: 'core' | 'layered'
  readonly description: string
}

const IDENTITY: Quaternion = { x: 0, y: 0, z: 0, w: 1 }

function axisQuat(axis: 'x' | 'y' | 'z', degrees: number): Quaternion {
  const half = (degrees * Math.PI) / 360
  const s = Math.sin(half)
  const w = Math.cos(half)
  if (axis === 'x') return { x: s, y: 0, z: 0, w }
  if (axis === 'y') return { x: 0, y: s, z: 0, w }
  return { x: 0, y: 0, z: s, w }
}

function transform(position: Vec3, scale: Vec3, rotation: Quaternion = IDENTITY): Transform {
  return { position: { ...position }, rotation: { ...rotation }, scale: { ...scale }, pivot: { x: 0, y: 0, z: 0 } }
}

function cinematicExtras(
  semanticId: string,
  role: string,
  initialState?: string,
): JsonRecord {
  return {
    modlerCinematic: {
      version: CINEMATIC_FIXTURE_SCHEMA_VERSION,
      fixture: 'cinematic-i0',
      semanticId,
      role,
      ...(initialState === undefined ? {} : { initialState }),
    },
  }
}

function tag<T extends GroupRecord | PartRecord>(
  node: T,
  semanticId: string,
  role: string,
  initialState?: string,
): T {
  node.extras = cinematicExtras(semanticId, role, initialState)
  return node
}

function assignMaterial(part: PartRecord, materialId: string): PartRecord {
  for (const face of part.mesh.faces) face.materialId = materialId
  return part
}

function prim(
  kind: PrimitiveKind,
  options: {
    id: string
    name: string
    parentGroupId: string
    position: Vec3
    scale: Vec3
    rotation?: Quaternion
    baseColor?: Rgba
    semanticId?: string
    role?: string
    initialState?: string
    materialId?: string
  },
): PartRecord {
  const part = createPrimitivePart({
    id: options.id,
    name: options.name,
    kind,
    parentGroupId: options.parentGroupId,
    baseColor: options.baseColor,
    transform: transform(options.position, options.scale, options.rotation),
  })
  if (options.materialId !== undefined) assignMaterial(part, options.materialId)
  if (options.semanticId !== undefined) {
    tag(part, options.semanticId, options.role ?? options.semanticId, options.initialState)
  }
  return part
}

const COLOR = {
  hull: [92, 98, 107, 255] as Rgba,
  hullDark: [38, 42, 50, 255] as Rgba,
  panel: [128, 134, 142, 255] as Rgba,
  curved: [104, 112, 122, 255] as Rgba,
  cavity: [12, 13, 17, 255] as Rgba,
  craft: [150, 140, 120, 255] as Rgba,
  craftDark: [70, 66, 58, 255] as Rgba,
  amber: [255, 170, 40, 255] as Rgba,
  silhouette: [16, 17, 20, 255] as Rgba,
  dust: [170, 165, 150, 110] as Rgba,
  bolt: [178, 182, 188, 255] as Rgba,
}

function fixtureMaterials(): MaterialRecord[] {
  return [
    { id: 'mat-hull-graphite', name: 'Hull graphite', color: COLOR.hull, metallic: 0.35, roughness: 0.6 },
    { id: 'mat-hull-dark', name: 'Hull dark', color: COLOR.hullDark, metallic: 0.2, roughness: 0.8 },
    { id: 'mat-panel-albedo', name: 'Panel shared albedo', color: COLOR.panel, metallic: 0.45, roughness: 0.5 },
    { id: 'mat-curved-panel', name: 'Curved panel', color: COLOR.curved, metallic: 0.3, roughness: 0.65 },
    { id: 'mat-cavity', name: 'Cavity black', color: COLOR.cavity, roughness: 1 },
    { id: 'mat-craft', name: 'Craft warm grey', color: COLOR.craft, metallic: 0.3, roughness: 0.55 },
    { id: 'mat-craft-dark', name: 'Craft dark', color: COLOR.craftDark, metallic: 0.2, roughness: 0.75 },
    { id: 'mat-amber-emissive', name: 'Amber emissive', color: COLOR.amber, emissive: [1, 0.55, 0.08], emissiveStrength: 1 },
    // Per-relay materials (7.6, F1 in 7.2.md): one rest-off record per
    // relay so staggered emissiveStrength lanes can address each relay
    // independently. The emissive triple is retained so a strength-1 lane
    // lights the relay; rest effective emission is triple * 0 = black.
    ...Array.from({ length: 9 }, (_, i) => ({
      id: cinematicRelayMaterialId(i + 1),
      name: `Relay amber ${String(i + 1).padStart(2, '0')}`,
      color: [230, 145, 30, 255] as Rgba,
      emissive: [0.9, 0.45, 0.06] as [number, number, number],
      emissiveStrength: 0,
    })),
    { id: 'mat-eye-dormant', name: 'Eye dormant', color: [8, 9, 13, 255], roughness: 0.9 },
    { id: 'mat-eye-core', name: 'Eye core dormant', color: [5, 7, 12, 255], roughness: 0.9 },
    { id: 'mat-nav-red', name: 'Navigation red', color: [220, 30, 25, 255], emissive: [1, 0.08, 0.05], emissiveStrength: 1 },
    { id: 'mat-nav-green', name: 'Navigation green', color: [30, 200, 90, 255], emissive: [0.1, 1, 0.35], emissiveStrength: 1 },
    { id: 'mat-nav-white', name: 'Navigation white', color: [240, 240, 235, 255], emissive: [1, 1, 0.95], emissiveStrength: 1 },
    { id: 'mat-engine-glow', name: 'Engine glow', color: [255, 140, 60, 255], emissive: [1, 0.4, 0.1], emissiveStrength: 0.8 },
    { id: 'mat-bolt', name: 'Bolt steel', color: COLOR.bolt, metallic: 0.8, roughness: 0.35 },
    { id: 'mat-dust', name: 'Dust chips', color: COLOR.dust, alphaMode: 'BLEND', roughness: 1 },
    { id: 'mat-silhouette', name: 'Foreground silhouette', color: COLOR.silhouette, roughness: 1 },
  ]
}

/** Deterministic mulberry32 PRNG (fixed seed; dust placement only). */
function mulberry32(seed: number): () => number {
  let state = seed >>> 0
  return () => {
    state = (state + 0x6d2b79f5) >>> 0
    let t = state
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

const DECAL_TEXTURE_ID = 'cin-decal-texture'
const DECAL_FACE_ID = 'cin-curved-panel-face-seg-r0-c2'

/** Seamless-in-intent 16x16 decal page: dark field, amber diagonal, ticks. */
function decalPixels(): Uint8Array {
  const size = 16
  const pixels = new Uint8Array(size * size * 4)
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const at = (y * size + x) * 4
      let rgb: [number, number, number] = [30, 34, 40]
      if (x === 0 || y === 0 || x === size - 1 || y === size - 1) rgb = [200, 205, 210]
      else if (Math.abs(x - y) <= 1) rgb = [255, 170, 40]
      else if (y === 3 && x % 4 === 0) rgb = [235, 235, 230]
      pixels[at] = rgb[0]
      pixels[at + 1] = rgb[1]
      pixels[at + 2] = rgb[2]
      pixels[at + 3] = 255
    }
  }
  return pixels
}

/**
 * Curved panel mesh: a 5x3 grid bent about +Y (radius 6 m, +/-30 degrees).
 * Face normals therefore fan across yaw; the dressed variant maps the
 * decal texture onto `seg-r0-c2`, the plain variant keeps it solid with
 * identical vertex/face ids so only appearance differs.
 */
function curvedPanelMesh(dressed: boolean): Mesh {
  const partId = 'cin-curved-panel'
  const columns = 5
  const rows = 3
  const radius = 6
  const halfAngle = Math.PI / 6
  const heights = [-1.5, 0, 1.5]
  const vertices: Mesh['vertices'] = []
  const grid: string[][] = []
  for (let row = 0; row < rows; row += 1) {
    const ids: string[] = []
    for (let col = 0; col < columns; col += 1) {
      const theta = -halfAngle + ((2 * halfAngle * col) / (columns - 1))
      const id = `${partId}-vertex-r${row}-c${col}`
      ids.push(id)
      vertices.push({
        id,
        position: {
          x: radius * Math.sin(theta),
          y: heights[row],
          z: radius * (Math.cos(theta) - Math.cos(halfAngle)),
        },
      })
    }
    grid.push(ids)
  }
  const faces: Face[] = []
  for (let row = 0; row < rows - 1; row += 1) {
    for (let col = 0; col < columns - 1; col += 1) {
      const vertexIds = [grid[row][col], grid[row][col + 1], grid[row + 1][col + 1], grid[row + 1][col]]
      const faceId = `${partId}-face-seg-r${row}-c${col}`
      if (dressed && faceId === DECAL_FACE_ID) {
        faces.push({
          id: faceId,
          vertexIds,
          baseColor: COLOR.curved,
          textureId: DECAL_TEXTURE_ID,
          slot: 0,
          uvs: [
            { u: 0, v: 0 },
            { u: 1, v: 0 },
            { u: 1, v: 1 },
            { u: 0, v: 1 },
          ],
        })
      } else {
        faces.push({ id: faceId, vertexIds, baseColor: COLOR.curved, textureId: null, slot: null, uvs: null })
      }
    }
  }
  return { vertices, faces }
}

const pad2 = (value: number): string => String(value).padStart(2, '0')
export const cinematicRelayGroupId = (index1Based: number): string => `grp-relay-${pad2(index1Based)}`
export const cinematicRelayLampId = (index1Based: number): string => `cin-relay-${pad2(index1Based)}-lamp`
export const cinematicRelaySemanticId = (index1Based: number): string => `relay-group-${pad2(index1Based)}`
/** Per-relay rest-off material id (7.6): `mat-relay-amber-01..09`, index-aligned with the relay lamp/group ids above. */
export const cinematicRelayMaterialId = (index1Based: number): string => `mat-relay-amber-${pad2(index1Based)}`

export interface CinematicFixtureOptions {
  readonly variant?: CinematicFixtureVariant
}

/**
 * Build the fixture document. `dressed` default includes layered effects;
 * `plain` retains every core structural feature with identical ids and
 * omits only the layered parts listed in `absentSemanticIds`.
 */
export function createCinematicFixtureDocument(
  variant: CinematicFixtureVariant = 'dressed',
): ProjectDocument {
  const dressed = variant === 'dressed'
  const groups: GroupRecord[] = []
  const parts: PartRecord[] = []

  // --- Machine (~250 m core hull), front toward +Z ---------------------
  const machine = tag(
    createGroup({
      id: 'grp-machine', name: 'Machine',
      transform: transform({ x: 0, y: 28, z: -70 }, { x: 1, y: 1, z: 1 }),
    }),
    'machine-root', 'machine-root',
  )
  groups.push(machine)

  parts.push(prim('box', {
    id: 'cin-machine-hull', name: 'Machine hull (250 m core)', parentGroupId: 'grp-machine',
    position: { x: 0, y: 0, z: -10 }, scale: { x: 88, y: 52, z: 250 },
    baseColor: COLOR.hull, materialId: 'mat-hull-graphite',
    semanticId: 'machine-hull', role: 'machine-hull',
  }))

  // Front-wall fascia at machine-local z 122..128 (world 52..58) with a
  // real rectangular opening (x -14..14, y -8..10) and a 7 m deep cavity
  // between fascia back (z 52) and hull front (z 45) plus a back plate.
  const opening = tag(
    createGroup({ id: 'grp-opening', name: 'Aperture opening', parentGroupId: 'grp-machine' }),
    'aperture-opening', 'aperture-opening',
  )
  groups.push(opening)
  const fascia = (id: string, name: string, position: Vec3, scale: Vec3, semanticId: string) =>
    prim('box', {
      id, name, parentGroupId: 'grp-opening', position, scale,
      baseColor: COLOR.hullDark, materialId: 'mat-hull-dark', semanticId, role: semanticId,
    })
  parts.push(fascia('cin-opening-left', 'Opening frame left', { x: -29, y: 0, z: 125 }, { x: 30, y: 52, z: 6 }, 'opening-frame-left'))
  parts.push(fascia('cin-opening-right', 'Opening frame right', { x: 29, y: 0, z: 125 }, { x: 30, y: 52, z: 6 }, 'opening-frame-right'))
  parts.push(fascia('cin-opening-top', 'Opening frame top', { x: 0, y: 18, z: 125 }, { x: 28, y: 16, z: 6 }, 'opening-frame-top'))
  parts.push(fascia('cin-opening-bottom', 'Opening frame bottom', { x: 0, y: -17, z: 125 }, { x: 28, y: 18, z: 6 }, 'opening-frame-bottom'))
  // Retained structural bridge spanning the opening (geometry.md reserve).
  parts.push(prim('box', {
    id: 'cin-opening-bridge', name: 'Retained bridge across opening', parentGroupId: 'grp-opening',
    position: { x: 0, y: 1, z: 125 }, scale: { x: 28, y: 2.5, z: 4 },
    baseColor: COLOR.bolt, materialId: 'mat-bolt',
    semanticId: 'opening-bridge', role: 'retained-bridge',
  }))
  parts.push(prim('box', {
    id: 'cin-opening-cavity-back', name: 'Opening cavity back', parentGroupId: 'grp-opening',
    position: { x: 0, y: 1, z: 116.5 }, scale: { x: 28, y: 18, z: 1 },
    baseColor: COLOR.cavity, materialId: 'mat-cavity',
    semanticId: 'opening-cavity', role: 'opening-cavity',
  }))
  const cavityLip = (id: string, name: string, position: Vec3, scale: Vec3) =>
    prim('box', {
      id, name, parentGroupId: 'grp-opening', position, scale,
      baseColor: COLOR.cavity, materialId: 'mat-cavity',
    })
  parts.push(cavityLip('cin-opening-cavity-left', 'Cavity wall left', { x: -13.5, y: 1, z: 119.5 }, { x: 1, y: 18, z: 8 }))
  parts.push(cavityLip('cin-opening-cavity-right', 'Cavity wall right', { x: 13.5, y: 1, z: 119.5 }, { x: 1, y: 18, z: 8 }))
  parts.push(cavityLip('cin-opening-cavity-top', 'Cavity wall top', { x: 0, y: 9.5, z: 119.5 }, { x: 28, y: 1, z: 8 }))
  parts.push(cavityLip('cin-opening-cavity-bottom', 'Cavity wall bottom', { x: 0, y: -7.5, z: 119.5 }, { x: 28, y: 1, z: 8 }))

  // Stepped bow shadow caster: four ascending steps proud of the fascia,
  // each closer to +Z and taller than the last (scan-beat occluder anchor).
  groups.push(tag(
    createGroup({ id: 'grp-stepped-bow', name: 'Stepped bow', parentGroupId: 'grp-machine' }),
    'stepped-bow', 'stepped-bow',
  ))
  for (let step = 1; step <= 4; step += 1) {
    parts.push(prim('box', {
      id: `cin-stepped-bow-step-${pad2(step)}`, name: `Stepped bow step ${step}`,
      parentGroupId: 'grp-stepped-bow',
      position: { x: -36 + step * 2 + (step - 1) * 8, y: -20 + step * 3.5, z: 128 + step * 3 },
      scale: { x: 12, y: 6 + step * 4, z: 3 + step * 2 },
      baseColor: COLOR.hullDark, materialId: 'mat-hull-dark',
      semanticId: `stepped-bow-step-${pad2(step)}`, role: 'stepped-bow-step',
    }))
  }

  // Two scan panels: identical albedo/material, different normals.
  parts.push(prim('box', {
    id: 'cin-panel-flat', name: 'Scan panel flat', parentGroupId: 'grp-machine',
    position: { x: 24, y: -14, z: 129.5 }, scale: { x: 18, y: 10, z: 1 },
    baseColor: COLOR.panel, materialId: 'mat-panel-albedo',
    semanticId: 'panel-flat', role: 'scan-panel',
  }))
  const angledYaw = -35
  parts.push(prim('box', {
    id: 'cin-panel-angled', name: 'Scan panel angled', parentGroupId: 'grp-machine',
    position: { x: 26, y: 0, z: 130 }, scale: { x: 18, y: 10, z: 1 },
    rotation: axisQuat('y', angledYaw),
    baseColor: COLOR.panel, materialId: 'mat-panel-albedo',
    semanticId: 'panel-angled', role: 'scan-panel',
  }))
  // Panel mounts keep both panels visibly attached to the fascia.
  parts.push(prim('box', {
    id: 'cin-panel-flat-mount', name: 'Flat panel mount', parentGroupId: 'grp-machine',
    position: { x: 24, y: -14, z: 128 }, scale: { x: 14, y: 7, z: 2 },
    baseColor: COLOR.hullDark, materialId: 'mat-hull-dark',
  }))
  parts.push(prim('box', {
    id: 'cin-panel-angled-mount', name: 'Angled panel mount', parentGroupId: 'grp-machine',
    position: { x: 26, y: 0, z: 128.5 }, scale: { x: 14, y: 7, z: 3 },
    baseColor: COLOR.hullDark, materialId: 'mat-hull-dark',
  }))

  // Inset bolt: washer ring on the flat panel face, bolt head sunk into it.
  const boltGroup = tag(
    createGroup({
      id: 'grp-bolt-inset', name: 'Inset bolt', parentGroupId: 'grp-machine',
      transform: transform({ x: 20, y: -14, z: 130 }, { x: 1, y: 1, z: 1 }),
    }),
    'bolt-inset', 'inset-bolt',
  )
  groups.push(boltGroup)
  parts.push(prim('tube', {
    id: 'cin-bolt-washer', name: 'Bolt washer ring', parentGroupId: 'grp-bolt-inset',
    position: { x: 0, y: 0, z: 0 }, scale: { x: 1.8, y: 0.3, z: 1.8 },
    rotation: axisQuat('x', 90),
    baseColor: COLOR.bolt, materialId: 'mat-bolt',
  }))
  parts.push(prim('cylinder', {
    id: 'cin-bolt-head', name: 'Inset bolt head', parentGroupId: 'grp-bolt-inset',
    position: { x: 0, y: 0, z: 0.05 }, scale: { x: 0.8, y: 0.4, z: 0.8 },
    rotation: axisQuat('x', 90),
    baseColor: COLOR.bolt, materialId: 'mat-bolt',
    semanticId: 'bolt-head', role: 'inset-bolt',
  }))

  // Thin amber strip across the fascia top (final-hold lit cue anchor).
  parts.push(prim('box', {
    id: 'cin-amber-strip', name: 'Amber strip', parentGroupId: 'grp-machine',
    position: { x: 0, y: 23.5, z: 128.8 }, scale: { x: 56, y: 0.8, z: 0.6 },
    baseColor: dressed ? COLOR.amber : COLOR.hullDark,
    materialId: dressed ? 'mat-amber-emissive' : 'mat-hull-dark',
    semanticId: 'amber-strip', role: 'amber-strip',
    initialState: dressed ? 'lit' : 'unlit-plain-variant',
  }))

  // Nine relay groups along the fascia sill. Group order = stagger order.
  // Each dressed lamp consumes only its own rest-off material (7.6), so a
  // per-relay emissiveStrength lane never leaks into another relay.
  for (let index = 1; index <= 9; index += 1) {
    const group = tag(
      createGroup({
        id: cinematicRelayGroupId(index), name: `Relay group ${pad2(index)}`,
        parentGroupId: 'grp-machine',
        transform: transform({ x: -32 + (index - 1) * 8, y: -20, z: 128 }, { x: 1, y: 1, z: 1 }),
      }),
      cinematicRelaySemanticId(index), 'relay-group', 'off',
    )
    groups.push(group)
    if (dressed) {
      parts.push(prim('box', {
        id: cinematicRelayLampId(index), name: `Relay lamp ${pad2(index)}`,
        parentGroupId: cinematicRelayGroupId(index),
        position: { x: 0, y: 0, z: 0.8 }, scale: { x: 4.5, y: 1.4, z: 0.6 },
        baseColor: [230, 145, 30, 255], materialId: cinematicRelayMaterialId(index),
        semanticId: `relay-lamp-${pad2(index)}`, role: 'relay-lamp', initialState: 'off',
      }))
    }
  }

  // Layered dormant eye: outer ring, disc, circuit ring, core (front to back
  // +Z order is ring/disc/circuit/core stacked outward from the fascia).
  const eyeGroup = tag(
    createGroup({
      id: 'grp-eye', name: 'Layered eye', parentGroupId: 'grp-machine',
      transform: transform({ x: 0, y: 16, z: 128 }, { x: 1, y: 1, z: 1 }),
    }),
    'eye', 'layered-eye', 'dormant-off',
  )
  groups.push(eyeGroup)
  parts.push(prim('tube', {
    id: 'cin-eye-outer', name: 'Eye outer ring', parentGroupId: 'grp-eye',
    position: { x: 0, y: 0, z: 0.8 }, scale: { x: 11, y: 1.6, z: 11 },
    rotation: axisQuat('x', 90),
    baseColor: COLOR.hullDark, materialId: 'mat-hull-dark',
    semanticId: 'eye-outer', role: 'eye-layer', initialState: 'dormant-off',
  }))
  parts.push(prim('cylinder', {
    id: 'cin-eye-disc', name: 'Eye disc', parentGroupId: 'grp-eye',
    position: { x: 0, y: 0, z: 1.2 }, scale: { x: 8, y: 1, z: 8 },
    rotation: axisQuat('x', 90),
    baseColor: [8, 9, 13, 255], materialId: 'mat-eye-dormant',
    semanticId: 'eye-disc', role: 'eye-layer', initialState: 'dormant-off',
  }))
  parts.push(prim('tube', {
    id: 'cin-eye-circuit', name: 'Eye circuit ring', parentGroupId: 'grp-eye',
    position: { x: 0, y: 0, z: 2.0 }, scale: { x: 5.5, y: 0.5, z: 5.5 },
    rotation: axisQuat('x', 90),
    baseColor: [40, 90, 140, 255], materialId: 'mat-hull-graphite',
    semanticId: 'eye-circuit', role: 'eye-layer', initialState: 'dormant-off',
  }))
  if (dressed) {
    parts.push(prim('sphere', {
      id: 'cin-eye-core', name: 'Eye core (dormant)', parentGroupId: 'grp-eye',
      position: { x: 0, y: 0, z: 2.6 }, scale: { x: 3, y: 3, z: 1.6 },
      baseColor: [5, 7, 12, 255], materialId: 'mat-eye-core',
      semanticId: 'eye-core', role: 'eye-layer', initialState: 'dormant-off',
    }))
  }

  // Curved panel with (dressed) decal on the left fascia segment.
  const curved = assignMaterial(
    createPart({
      id: 'cin-curved-panel', name: 'Curved panel', parentGroupId: 'grp-machine',
      transform: transform({ x: -28, y: 14, z: 131 }, { x: 1, y: 1, z: 1 }),
      mesh: curvedPanelMesh(dressed),
    }),
    'mat-curved-panel',
  )
  tag(curved, 'curved-panel', 'curved-panel')
  parts.push(curved)

  // --- Craft (~7 m, asymmetric), yawed 180 so nose faces -Z world ------
  const craftRest = { x: 62, y: 36, z: 168 }
  const craft = tag(
    createGroup({
      id: 'grp-craft', name: 'Craft',
      transform: transform(craftRest, { x: 1, y: 1, z: 1 }, axisQuat('y', 180)),
    }),
    'craft-root', 'craft-root',
  )
  groups.push(craft)
  parts.push(prim('box', {
    id: 'cin-craft-hull', name: 'Craft hull', parentGroupId: 'grp-craft',
    position: { x: 0, y: 0, z: -0.4 }, scale: { x: 3.4, y: 1.7, z: 5 },
    baseColor: COLOR.craft, materialId: 'mat-craft',
    semanticId: 'craft-hull', role: 'craft-hull',
  }))
  // Asymmetry: offset spine + starboard canopy break the mirror symmetry.
  parts.push(prim('box', {
    id: 'cin-craft-spine', name: 'Craft spine offset', parentGroupId: 'grp-craft',
    position: { x: 0.6, y: 1.0, z: -0.6 }, scale: { x: 1.1, y: 0.5, z: 4.2 },
    baseColor: COLOR.craftDark, materialId: 'mat-craft-dark',
    semanticId: 'craft-spine', role: 'craft-hull',
  }))
  parts.push(prim('box', {
    id: 'cin-craft-canopy', name: 'Craft canopy starboard', parentGroupId: 'grp-craft',
    position: { x: 0.9, y: 0.95, z: 1.4 }, scale: { x: 1.2, y: 0.6, z: 1.8 },
    baseColor: [70, 90, 110, 255], materialId: 'mat-craft-dark',
    semanticId: 'craft-canopy', role: 'craft-hull',
  }))
  parts.push(prim('wedge', {
    id: 'cin-craft-nose', name: 'Craft nose', parentGroupId: 'grp-craft',
    position: { x: 0, y: -0.1, z: 2.8 }, scale: { x: 2.4, y: 1.1, z: 1.6 },
    baseColor: COLOR.craft, materialId: 'mat-craft',
    semanticId: 'craft-nose', role: 'craft-hull',
  }))
  // Deliberate overlapping control (port fin intersects the hull volume on
  // purpose — the known-intentional overlap control case) vs a clean
  // starboard counterpart that only touches nothing it should not.
  parts.push(prim('box', {
    id: 'cin-control-overlap', name: 'Control fin overlapping hull (deliberate)', parentGroupId: 'grp-craft',
    position: { x: -1.45, y: 0.2, z: -0.8 }, scale: { x: 0.18, y: 2.2, z: 2.8 },
    rotation: axisQuat('x', 18),
    baseColor: COLOR.craftDark, materialId: 'mat-craft-dark',
    semanticId: 'control-overlap', role: 'deliberate-overlapping-control',
  }))
  parts.push(prim('box', {
    id: 'cin-control-clean', name: 'Control fin clean starboard', parentGroupId: 'grp-craft',
    position: { x: 1.85, y: 0.2, z: -0.8 }, scale: { x: 0.18, y: 2.2, z: 2.8 },
    rotation: axisQuat('x', 18),
    baseColor: COLOR.craftDark, materialId: 'mat-craft-dark',
    semanticId: 'control-clean', role: 'control-surface',
  }))
  // Survey pod under the nose: housing + lens geometry only (no light node).
  const pod = tag(
    createGroup({
      id: 'grp-craft-pod', name: 'Survey pod', parentGroupId: 'grp-craft',
      transform: transform({ x: 0, y: -1.2, z: 2.2 }, { x: 1, y: 1, z: 1 }),
    }),
    'craft-pod', 'survey-pod', 'off-geometry-only',
  )
  groups.push(pod)
  parts.push(prim('box', {
    id: 'cin-pod-mount', name: 'Pod mount', parentGroupId: 'grp-craft-pod',
    position: { x: 0, y: 0.5, z: 0 }, scale: { x: 0.5, y: 0.7, z: 0.5 },
    baseColor: COLOR.craftDark, materialId: 'mat-craft-dark',
  }))
  parts.push(prim('cylinder', {
    id: 'cin-pod-housing', name: 'Pod housing', parentGroupId: 'grp-craft-pod',
    position: { x: 0, y: 0, z: 0.4 }, scale: { x: 1.2, y: 1.6, z: 1.2 },
    rotation: axisQuat('x', 90),
    baseColor: COLOR.craftDark, materialId: 'mat-craft-dark',
    semanticId: 'pod-housing', role: 'survey-pod',
  }))
  parts.push(prim('cylinder', {
    id: 'cin-pod-lens', name: 'Pod lens', parentGroupId: 'grp-craft-pod',
    position: { x: 0, y: 0, z: 1.3 }, scale: { x: 0.8, y: 0.25, z: 0.8 },
    rotation: axisQuat('x', 90),
    baseColor: [20, 40, 70, 255], materialId: 'mat-craft-dark',
    semanticId: 'pod-lens', role: 'survey-pod', initialState: 'off-geometry-only',
  }))
  // Twin motors at the aft end (local -Z); glow discs are layered-only.
  for (const [side, x] of [['port', -1.1], ['starboard', 1.1]] as const) {
    parts.push(prim('cylinder', {
      id: `cin-engine-${side}`, name: `Engine ${side}`, parentGroupId: 'grp-craft',
      position: { x, y: 0, z: -2.9 }, scale: { x: 1.1, y: 1.2, z: 1.1 },
      rotation: axisQuat('x', 90),
      baseColor: COLOR.craftDark, materialId: 'mat-craft-dark',
      semanticId: `engine-${side}`, role: 'engine-motor',
    }))
    if (dressed) {
      parts.push(prim('cylinder', {
        id: `cin-engine-glow-${side}`, name: `Engine glow ${side}`, parentGroupId: 'grp-craft',
        position: { x, y: 0, z: -3.55 }, scale: { x: 0.85, y: 0.12, z: 0.85 },
        rotation: axisQuat('x', 90),
        baseColor: [255, 140, 60, 255], materialId: 'mat-engine-glow',
        semanticId: `engine-glow-${side}`, role: 'engine-glow', initialState: 'lit-rest',
      }))
    }
  }
  // Distinctive navigation lights (layered): port red, starboard green,
  // stern white. Colours/materials differ per lamp on purpose.
  if (dressed) {
    parts.push(prim('sphere', {
      id: 'cin-nav-port', name: 'Navigation light port (red)', parentGroupId: 'grp-craft',
      position: { x: -1.9, y: 1.3, z: -0.8 }, scale: { x: 0.4, y: 0.4, z: 0.4 },
      baseColor: [220, 30, 25, 255], materialId: 'mat-nav-red',
      semanticId: 'nav-port', role: 'navigation-light', initialState: 'lit-rest',
    }))
    parts.push(prim('sphere', {
      id: 'cin-nav-starboard', name: 'Navigation light starboard (green)', parentGroupId: 'grp-craft',
      position: { x: 1.9, y: 1.3, z: -0.8 }, scale: { x: 0.4, y: 0.4, z: 0.4 },
      baseColor: [30, 200, 90, 255], materialId: 'mat-nav-green',
      semanticId: 'nav-starboard', role: 'navigation-light', initialState: 'lit-rest',
    }))
    parts.push(prim('sphere', {
      id: 'cin-nav-stern', name: 'Navigation light stern (white)', parentGroupId: 'grp-craft',
      position: { x: 0, y: 0.9, z: -3.2 }, scale: { x: 0.35, y: 0.35, z: 0.35 },
      baseColor: [240, 240, 235, 255], materialId: 'mat-nav-white',
      semanticId: 'nav-stern', role: 'navigation-light', initialState: 'lit-rest',
    }))
  }

  // --- Removable foreground silhouette + two dust banks (layered) ------
  if (dressed) {
    const foreground = tag(
      createGroup({
        id: 'grp-foreground-silhouette', name: 'Foreground silhouette (removable)',
        transform: transform({ x: -52, y: 34, z: 196 }, { x: 1, y: 1, z: 1 }, axisQuat('y', 14)),
      }),
      'foreground-silhouette', 'foreground-occluder',
    )
    groups.push(foreground)
    const slab = (id: string, name: string, position: Vec3, scale: Vec3, rotation?: Quaternion) =>
      prim('box', {
        id, name, parentGroupId: 'grp-foreground-silhouette', position, scale, rotation,
        baseColor: COLOR.silhouette, materialId: 'mat-silhouette',
        semanticId: id === 'cin-foreground-main' ? 'foreground-silhouette-main' : undefined,
        role: id === 'cin-foreground-main' ? 'foreground-occluder' : undefined,
      })
    parts.push(slab('cin-foreground-main', 'Foreground silhouette main', { x: 0, y: 0, z: 0 }, { x: 20, y: 30, z: 2 }))
    parts.push(slab('cin-foreground-spike-a', 'Foreground silhouette spike A', { x: 7, y: 17, z: 0 }, { x: 4, y: 10, z: 2 }))
    parts.push(slab('cin-foreground-spike-b', 'Foreground silhouette spike B', { x: -6, y: 16, z: 0 }, { x: 3, y: 8, z: 2 }, axisQuat('z', -12)))

    const rng = mulberry32(0x20261224)
    const dustBank = (
      groupId: string, semanticId: string, name: string, center: Vec3,
      count: number, spread: Vec3,
    ): void => {
      groups.push(tag(
        createGroup({
          id: groupId, name,
          transform: transform(center, { x: 1, y: 1, z: 1 }),
        }),
        semanticId, 'dust-bank',
      ))
      for (let index = 0; index < count; index += 1) {
        const at = (n: number): number => (rng() * 2 - 1) * n
        const size = 0.8 + rng() * 2.4
        parts.push(prim('box', {
          id: `${groupId}-chip-${pad2(index + 1)}`, name: `${name} chip ${pad2(index + 1)}`,
          parentGroupId: groupId,
          position: { x: at(spread.x), y: at(spread.y), z: at(spread.z) },
          scale: { x: size, y: 0.25 + rng() * 0.7, z: size * (0.6 + rng() * 0.8) },
          rotation: axisQuat('y', rng() * 180),
          baseColor: COLOR.dust, materialId: 'mat-dust',
        }))
      }
    }
    // Depth-separated: near bank sits in the pullback foreground, far bank
    // floats above/right of the machine face between craft and fascia.
    dustBank('grp-dust-near', 'dust-bank-near', 'Dust bank near', { x: -28, y: 22, z: 178 }, 16, { x: 26, y: 14, z: 10 })
    dustBank('grp-dust-far', 'dust-bank-far', 'Dust bank far', { x: 38, y: 44, z: 76 }, 12, { x: 24, y: 10, z: 6 })
  }

  const cameras = createCinematicCameras()
  const clip = createCinematicClip(craftRest)

  return createProject({
    id: CINEMATIC_FIXTURE_PROJECT_ID,
    name: 'Cinematic I0 disposable fixture (synthetic)',
    groups,
    parts,
    textures: dressed
      ? [{
          id: DECAL_TEXTURE_ID,
          ownerPartId: 'cin-curved-panel',
          width: 16,
          height: 16,
          pixels: decalPixels(),
        }]
      : [],
    materials: fixtureMaterials(),
    cameras,
    clips: [clip],
    // presentation deliberately omitted: absence = legacy defaults.
  })
}

function createCinematicCameras() {
  const cam = (
    id: string, name: string, position: Vec3, target: Vec3, fovDegrees: number,
  ) => ({ id, name, position, target, projection: 'perspective' as const, fovDegrees })
  return [
    cam('shot-wide', 'Wide / final hold', { x: 85, y: 55, z: 285 }, { x: 0, y: 28, z: 40 }, 40),
    cam('shot-side-entry', 'Side entry', { x: -95, y: 42, z: 175 }, { x: 10, y: 32, z: 95 }, 45),
    cam('shot-chase', 'Shoulder chase', { x: 38, y: 38, z: 130 }, { x: 0, y: 30, z: 70 }, 50),
    cam('shot-scan', 'Hull scan', { x: 34, y: 34, z: 108 }, { x: 24, y: 20, z: 58 }, 38),
    cam('shot-relay', 'Relay sill', { x: 0, y: 18, z: 108 }, { x: 0, y: 8, z: 58 }, 35),
    cam('shot-eye', 'Eye close', { x: 8, y: 50, z: 108 }, { x: 0, y: 44, z: 58 }, 35),
  ]
}

/** Legacy blockout flight: craft-group pose keys only, plus beat markers. */
function createCinematicClip(craftRest: Vec3): AnimationClip {
  const yaw180 = axisQuat('y', 180)
  const pose = (frame: number, position: Vec3): PoseKey => ({
    frame,
    position: { ...position },
    rotation: { ...yaw180 },
  })
  const keys: PoseKey[] = [
    pose(0, craftRest),
    pose(72, { x: 44, y: 34, z: 150 }),
    pose(144, { x: 28, y: 33, z: 118 }),
    pose(240, { x: 18, y: 32, z: 92 }),
    pose(360, { x: -4, y: 30, z: 84 }),
    pose(456, { x: -10, y: 29, z: 78 }),
    pose(528, { x: -8, y: 27, z: 82 }),
    pose(600, { x: -2, y: 30, z: 96 }),
    pose(744, { x: 8, y: 38, z: 152 }),
    pose(816, { x: 14, y: 44, z: 214 }),
  ]
  return {
    id: CINEMATIC_FIXTURE_CLIP_ID,
    name: 'Cinematic I0 blockout flight (legacy 24 fps)',
    endFrame: CINEMATIC_DURATION_SECONDS * ANIMATION_FPS,
    loop: false,
    tracks: [{ nodeId: 'grp-craft', keys }],
    markers: createCinematicStoryboard().map((beat) => ({
      id: `marker-${beat.id}`,
      name: `${beat.id} ${beat.name}`,
      frame: beat.startFrame24,
    })),
  }
}

/** Static geometry baseline (deterministic cost record; no renderer). */
export interface CinematicStaticCosts {
  readonly partCount: number
  readonly groupCount: number
  readonly cameraCount: number
  readonly clipCount: number
  readonly materialCount: number
  readonly textureCount: number
  readonly textureBytes: number
  readonly vertexCount: number
  readonly faceCount: number
  /** Fan-triangulated estimate: sum(max(0, corners - 2)) over faces. */
  readonly triangleCount: number
}

export function countCinematicStaticCosts(document: ProjectDocument): CinematicStaticCosts {
  let vertexCount = 0
  let faceCount = 0
  let triangleCount = 0
  for (const part of document.parts) {
    vertexCount += part.mesh.vertices.length
    faceCount += part.mesh.faces.length
    for (const face of part.mesh.faces) {
      triangleCount += Math.max(0, face.vertexIds.length - 2)
    }
  }
  return {
    partCount: document.parts.length,
    groupCount: document.groups.length,
    cameraCount: document.cameras?.length ?? 0,
    clipCount: document.clips.length,
    materialCount: document.materials?.length ?? 0,
    textureCount: document.textures.length,
    textureBytes: document.textures.reduce((sum, t) => sum + t.pixels.byteLength, 0),
    vertexCount,
    faceCount,
    triangleCount,
  }
}

/**
 * Legacy defaults made explicit (I0 baseline). Values are read from the
 * documented absence semantics in `document.ts` (`ProjectPresentation`)
 * and the shared 24 fps constant, never invented per-render.
 */
export function createCinematicLegacyDefaults() {
  return {
    animationFps: ANIMATION_FPS,
    documentVersion: DOCUMENT_VERSION,
    texturePageSize: { ...DEFAULT_TEXTURE_PAGE_SIZE },
    presentationAbsentMeans: {
      background: 'transparent',
      ditheredLighting: true,
      antialias: true,
      outlines: false,
      glow: false,
      grain: 'absent-legacy-uv-path',
      ambient: 'legacy-ambient-floor-only',
      directional: 'legacy-fixed-key',
      pointLights: 'none',
    },
    fixturePresentation: 'omitted-absent-means-legacy-defaults',
    clipShape: 'pose-tracks-plus-camera-lane-only-legacy',
  } as const
}

/** Host versions declared in the repo at authoring time (ranges). */
export const CINEMATIC_FIXTURE_HOST_VERSIONS = {
  packageVersion: '0.1.0',
  documentVersion: DOCUMENT_VERSION,
  animationFps: ANIMATION_FPS,
  threeRange: '^0.181.0',
  typescriptRange: '^5.9.3',
  vitestRange: '^4.0.0',
  tauriRange: '^2.13.0',
  source: 'package.json and src-tauri/tauri.conf.json at I0 authoring time',
} as const

/**
 * Performance budgets (integration.md: 16.7 ms at 720p is the initial
 * 60 Hz target). These are calibration targets for later gates; I0 makes
 * no measured claim — `measured` stays null until a disposable renderer
 * run is explicitly requested and pinned.
 */
export const CINEMATIC_PERFORMANCE_BUDGETS = {
  status: 'budget-only-unverified-in-i0',
  measured: null,
  resolution: { width: 1280, height: 720 },
  frameTimeMs: { medianTarget: 16.7, p95BudgetMs: 33.4, basis: '16.7 ms at 720p initial 60 Hz target (integration.md); p95 budget is 2x frame, to calibrate' },
  geometryCaps: { maxParts: 160, maxTriangles: 20000, maxTextures: 4 },
  drawCallBudget: 128,
  requiredPinning: [
    'hardware', 'build', 'backend', 'quality', 'resolution',
    'warmup', 'sampleSize', 'smallAndDenseWorkloads',
  ],
  recordPerRun: [
    'medianFrameTimeMs', 'p95FrameTimeMs', 'missedFrames',
    'cpuCostMs', 'gpuCostMs', 'drawCalls', 'triangles', 'memoryBytes', 'effectCostDeltas',
  ],
} as const

/** Behaviors the I0 fixture deliberately cannot express yet. */
export const CINEMATIC_UNSUPPORTED_BEHAVIORS = [
  {
    id: 'unsupported-material-property-tracks',
    behavior: 'Eye awakening, relay flicker/stagger animation, amber pulse, engine power-down curves',
    reason: 'Legacy clips carry pose (and camera/texture-variant) keys only; no typed property lanes exist yet (M02). Rest-state materials encode off/dormant/lit only.',
    blockedBy: 'lowpoly-modler-5pss.1.2',
  },
  {
    id: 'unsupported-parented-spotlight',
    behavior: 'Real spotlight parented to the survey pod, cone/aim/range animation, shadow casting and penumbra',
    reason: 'No typed light nodes or spotlight shading in the document model yet; presentation point lights are world-static and capped. Pod is geometry only.',
    blockedBy: 'lowpoly-modler-5pss.3.1',
  },
  {
    id: 'unsupported-fog-and-volumetrics',
    behavior: 'Ordered dithered fog, depth-clipped banks, spotlight shafts, seeded dust particles',
    reason: 'Dust banks are seeded low-poly chips marking depth layers, not particles or atmosphere (R06/R07/R10).',
    blockedBy: 'lowpoly-modler-5pss.3.6',
  },
  {
    id: 'unsupported-60fps-authored-clip',
    behavior: 'Authoring or retiming a clip at 60 fps',
    reason: 'Authored time base stays 24 fps (ANIMATION_FPS). The 60 fps clock is a deterministic output-sample schedule only (M01/M04 pending).',
    blockedBy: 'lowpoly-modler-5pss.1.1',
  },
  {
    id: 'unsupported-measured-evidence',
    behavior: 'Measured pixel occupancy, median/p95 frame times, GPU costs, occlusion proof',
    reason: 'I0 records planned occupancy targets, budgets, and static geometry costs only. Measurement needs an explicitly requested disposable renderer run; none was captured.',
    blockedBy: 'lowpoly-modler-5pss.7.2',
  },
  {
    id: 'unsupported-engine-delivery',
    behavior: 'Godot/Unity/Unreal cinematic reconstruction claims',
    reason: 'No engine probe has run. Delivery is D-work (I4); absent evidence is unverified, not passing.',
    blockedBy: 'lowpoly-modler-5pss.6.8',
  },
] as const

/** Scale anchors: nominal spec values vs the authored part dimensions. */
export const CINEMATIC_SCALE_ANCHORS = [
  {
    semanticId: 'craft-hull',
    nominalMeters: 7,
    authoredSpanMeters: 7.1,
    basis: 'nose front local z=3.6 to glow-disc rear z=-3.5; hull core itself is 5 m of the 7 m craft',
  },
  {
    semanticId: 'machine-hull',
    nominalMeters: 250,
    authoredSpanMeters: 250,
    basis: 'core hull box z scale; total fascia-to-stern extent is ~263 m (roughly-250 m machine)',
  },
] as const

function semanticRegistry(document: ProjectDocument): CinematicSemanticEntry[] {
  const push = (semanticId: string, nodeId: string, role: string, layer: 'core' | 'layered', description: string, faceId?: string) => {
    entries.push({
      semanticId, nodeId, role, layer, description,
      ...(faceId === undefined ? {} : { faceId }),
    })
  }
  const entries: CinematicSemanticEntry[] = []
  const has = (nodeId: string): boolean =>
    document.parts.some((p) => p.id === nodeId) || document.groups.some((g) => g.id === nodeId)

  push('craft-root', 'grp-craft', 'craft-root', 'core', '7 m asymmetric craft root (clip-tracked)')
  push('craft-hull', 'cin-craft-hull', 'craft-hull', 'core', 'Craft hull core')
  push('craft-pod', 'grp-craft-pod', 'survey-pod', 'core', 'Survey pod group (geometry only; no light node in I0)')
  push('pod-lens', 'cin-pod-lens', 'survey-pod', 'core', 'Pod lens disc, future spotlight aim anchor')
  push('engine-port', 'cin-engine-port', 'engine-motor', 'core', 'Port motor (paired motor power-down anchor)')
  push('engine-starboard', 'cin-engine-starboard', 'engine-motor', 'core', 'Starboard motor (paired motor power-down anchor)')
  push('control-overlap', 'cin-control-overlap', 'deliberate-overlapping-control', 'core', 'Deliberate overlapping control fin intersecting hull volume')
  push('control-clean', 'cin-control-clean', 'control-surface', 'core', 'Clean starboard control fin (contrast control)')
  push('machine-root', 'grp-machine', 'machine-root', 'core', '~250 m machine root')
  push('machine-hull', 'cin-machine-hull', 'machine-hull', 'core', 'Machine core hull, 250 m along local Z')
  push('aperture-opening', 'grp-opening', 'aperture-opening', 'core', 'Front-wall opening group (real hole + cavity)')
  push('opening-bridge', 'cin-opening-bridge', 'retained-bridge', 'core', 'Retained structural bridge spanning the opening')
  push('opening-cavity', 'cin-opening-cavity-back', 'opening-cavity', 'core', 'Cavity back plate seen through the opening')
  for (let step = 1; step <= 4; step += 1) {
    push(`stepped-bow-step-${pad2(step)}`, `cin-stepped-bow-step-${pad2(step)}`, 'stepped-bow-step', 'core', `Stepped bow shadow-caster step ${step}`)
  }
  push('stepped-bow', 'grp-stepped-bow', 'stepped-bow', 'core', 'Stepped bow family group (steps 01-04 ascending in height and +Z protrusion)')
  push('panel-flat', 'cin-panel-flat', 'scan-panel', 'core', 'Flat scan panel; identical albedo to panel-angled, normal +Z')
  push('panel-angled', 'cin-panel-angled', 'scan-panel', 'core', 'Angled scan panel (yaw -35 deg); identical albedo to panel-flat')
  push('bolt-inset', 'grp-bolt-inset', 'inset-bolt', 'core', 'Inset bolt group (washer ring + sunken bolt head) on flat panel')
  push('amber-strip', 'cin-amber-strip', 'amber-strip', 'core', 'Thin amber strip across fascia top')
  for (let index = 1; index <= 9; index += 1) {
    push(cinematicRelaySemanticId(index), cinematicRelayGroupId(index), 'relay-group', 'core', `Relay group ${pad2(index)} (stagger order ${index} of 9)`)
  }
  push('eye', 'grp-eye', 'layered-eye', 'core', 'Layered eye group (ring/disc/circuit/core stacked toward +Z)')
  push('eye-outer', 'cin-eye-outer', 'eye-layer', 'core', 'Eye outer ring')
  push('eye-disc', 'cin-eye-disc', 'eye-layer', 'core', 'Eye dormant disc')
  push('eye-circuit', 'cin-eye-circuit', 'eye-layer', 'core', 'Eye circuit ring layer')
  push('curved-panel', 'cin-curved-panel', 'curved-panel', 'core', 'Curved panel (bent grid, fanning normals)')
  if (has('cin-eye-core')) {
    push('eye-core', 'cin-eye-core', 'eye-layer', 'layered', 'Eye core, dormant black at rest (awakening is a future material track)')
  }
  for (let index = 1; index <= 9; index += 1) {
    if (has(cinematicRelayLampId(index))) {
      push(`relay-lamp-${pad2(index)}`, cinematicRelayLampId(index), 'relay-lamp', 'layered', `Relay lamp ${pad2(index)}, rest off`)
    }
  }
  if (has('cin-curved-panel')) {
    const curved = document.parts.find((p) => p.id === 'cin-curved-panel')
    const decalFace = curved?.mesh.faces.find((f) => f.id === DECAL_FACE_ID)
    if (decalFace !== undefined && decalFace.textureId === DECAL_TEXTURE_ID) {
      push('curved-decal', 'cin-curved-panel', 'decal', 'layered', 'Decal texture mapped on curved panel face seg-r0-c2', DECAL_FACE_ID)
    }
  }
  if (has('cin-nav-port')) push('nav-port', 'cin-nav-port', 'navigation-light', 'layered', 'Port navigation light (red emissive)')
  if (has('cin-nav-starboard')) push('nav-starboard', 'cin-nav-starboard', 'navigation-light', 'layered', 'Starboard navigation light (green emissive)')
  if (has('cin-nav-stern')) push('nav-stern', 'cin-nav-stern', 'navigation-light', 'layered', 'Stern navigation light (white emissive)')
  if (has('cin-engine-glow-port')) push('engine-glow-port', 'cin-engine-glow-port', 'engine-glow', 'layered', 'Port engine glow disc')
  if (has('cin-engine-glow-starboard')) push('engine-glow-starboard', 'cin-engine-glow-starboard', 'engine-glow', 'layered', 'Starboard engine glow disc')
  if (has('grp-foreground-silhouette')) push('foreground-silhouette', 'grp-foreground-silhouette', 'foreground-occluder', 'layered', 'Removable foreground silhouette occluder group')
  if (has('grp-dust-near')) push('dust-bank-near', 'grp-dust-near', 'dust-bank', 'layered', 'Near dust bank (foreground depth layer, seeded chips)')
  if (has('grp-dust-far')) push('dust-bank-far', 'grp-dust-far', 'dust-bank', 'layered', 'Far dust bank (depth-separated from near bank)')
  return entries
}

/** Every semantic id that exists only in the dressed variant, in order. */
export const ALL_LAYERED_SEMANTIC_IDS: readonly string[] = [
  'eye-core',
  ...Array.from({ length: 9 }, (_, i) => `relay-lamp-${pad2(i + 1)}`),
  'curved-decal',
  'nav-port',
  'nav-starboard',
  'nav-stern',
  'engine-glow-port',
  'engine-glow-starboard',
  'foreground-silhouette',
  'dust-bank-near',
  'dust-bank-far',
]

/** Full I0 fixture bundle: document plus every recorded baseline. */
export interface CinematicFixture {
  readonly variant: CinematicFixtureVariant
  readonly document: ProjectDocument
  readonly clip: AnimationClip
  readonly storyboard: readonly CinematicBeat[]
  readonly outputClocks: readonly CinematicOutputClock[]
  readonly semanticRegistry: readonly CinematicSemanticEntry[]
  /** Dressed-only semantic ids absent from this (plain) variant. */
  readonly absentSemanticIds: readonly string[]
  readonly scaleAnchors: typeof CINEMATIC_SCALE_ANCHORS
  readonly legacyDefaults: ReturnType<typeof createCinematicLegacyDefaults>
  readonly hostVersions: typeof CINEMATIC_FIXTURE_HOST_VERSIONS
  readonly performanceBudgets: typeof CINEMATIC_PERFORMANCE_BUDGETS
  readonly staticCosts: CinematicStaticCosts
  readonly unsupportedBehaviors: typeof CINEMATIC_UNSUPPORTED_BEHAVIORS
}

/**
 * Generate the fixture. Pure and deterministic: no clocks, no ambient
 * randomness (dust uses a fixed-seed PRNG), no shared mutable state
 * between calls, no artist/live project data.
 */
export function createCinematicFixture(
  options: CinematicFixtureOptions = {},
): CinematicFixture {
  const variant = options.variant ?? 'dressed'
  const document = createCinematicFixtureDocument(variant)
  const clip = document.clips[0]
  if (clip === undefined) throw new Error('cinematic fixture clip missing')
  const registry = semanticRegistry(document)
  const present = new Set(registry.map((entry) => entry.semanticId))
  // Layered ids are exactly those a dressed build would add.
  const layeredAbsent = variant === 'plain'
    ? ALL_LAYERED_SEMANTIC_IDS.filter((id) => !present.has(id))
    : []
  return {
    variant,
    document,
    clip,
    storyboard: createCinematicStoryboard(),
    outputClocks: createCinematicOutputClocks(),
    semanticRegistry: registry,
    absentSemanticIds: layeredAbsent,
    scaleAnchors: CINEMATIC_SCALE_ANCHORS,
    legacyDefaults: createCinematicLegacyDefaults(),
    hostVersions: CINEMATIC_FIXTURE_HOST_VERSIONS,
    performanceBudgets: CINEMATIC_PERFORMANCE_BUDGETS,
    staticCosts: countCinematicStaticCosts(document),
    unsupportedBehaviors: CINEMATIC_UNSUPPORTED_BEHAVIORS,
  }
}

/** Resolve a semantic id to its node id via registry or node extras. */
export function findCinematicSemanticNodeId(
  document: ProjectDocument,
  semanticId: string,
): string | null {
  const fromRegistry = semanticRegistry(document).find(
    (entry) => entry.semanticId === semanticId,
  )
  if (fromRegistry !== undefined) return fromRegistry.nodeId
  for (const node of [...document.groups, ...document.parts]) {
    const record = node.extras?.modlerCinematic
    if (
      typeof record === 'object' && record !== null && !Array.isArray(record) &&
      (record as { semanticId?: unknown }).semanticId === semanticId
    ) {
      return node.id
    }
  }
  return null
}
