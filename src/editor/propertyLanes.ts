/**
 * Typed clip property lanes and deterministic scene sampling (M02).
 *
 * A lane is identified by target kind, stable target id and allowlisted
 * property — never an arbitrary object path. The registry below is the
 * allowlist: it defines each property's value codec, accepted domain,
 * interpolation, rest lookup key, overlay destination and delivery scope.
 * Stepped lanes (booleans and enums) take the value of the greatest key at
 * or before the sample frame; continuous scalars interpolate linearly (or
 * with the lower key's outgoing `eased` smoothstep) and RGB values
 * interpolate in linear light. Outside the keyed interval the endpoint keys
 * clamp. Missing lanes produce no override, so authored values inherit.
 *
 * Built-in lanes are node visibility and shared-material emission
 * (`emissive`, `emissiveStrength`), opacity and `tint` (the material's
 * linear `mapTint` triple). Camera FOV deliberately stays on the camera
 * lanes. Light, environment, VFX and project-presentation owners register
 * further descriptors against this contract via
 * {@link createPropertyRegistry}; their values use the same codecs.
 *
 * Everything here is pure and data-only: resolved tracks and sampled
 * overlays are plain JSON-safe records, so they survive `structuredClone`
 * (worker `postMessage`) and JSON round trips unchanged. Sampling never
 * mutates the document or the clip.
 */

import type {
  AnimationClip,
  PropertyKeyEasing,
  PropertyLane,
  PropertyLaneKey,
  PropertyLaneValue,
  PropertyTargetKind,
} from './animationTypes'
import type { ProjectDocument } from './document'

/** Value codec of a registered property. */
export type PropertyValueKind = 'boolean' | 'enum' | 'scalar' | 'rgb'

/** Interpolation policy of a registered property. */
export type PropertyInterpolation = 'stepped' | 'linear'

/** Encoding of authored RGB triples; interpolation is always linear-light. */
export type PropertyRgbEncoding = 'linear' | 'srgb'

/** Stable id a singleton (`project`) property lane must target. */
export const PROJECT_PROPERTY_TARGET_ID = 'project'

/**
 * One allowlist entry: everything a consumer needs to validate, sample and
 * deliver one property without knowing its concrete owner. Descriptors are
 * plain data so resolved tracks carrying them stay worker-serializable.
 */
export interface PropertyDescriptor {
  /** Target kind this property applies to. */
  readonly targetKind: PropertyTargetKind
  /** Allowlisted property name as stored on the lane. */
  readonly property: string
  /** Value codec used to validate and clone key values. */
  readonly valueKind: PropertyValueKind
  /** Stepped for boolean/enum, linear for scalar/RGB. */
  readonly interpolation: PropertyInterpolation
  /** Human-readable unit (`'multiplier'`, `'opacity'`, `'linear-rgb'`, …). */
  readonly unit?: string
  /** Inclusive scalar domain minimum; RGB lanes apply it per channel. */
  readonly min?: number
  /** Inclusive scalar domain maximum; RGB lanes apply it per channel. */
  readonly max?: number
  /** Allowed values; required for `enum` descriptors. */
  readonly enumValues?: readonly string[]
  /** RGB authored encoding; absent means linear encoding. */
  readonly rgbEncoding?: PropertyRgbEncoding
  /** True when the property addresses the singleton project target. */
  readonly singleton?: boolean
  /**
   * Rest-lookup key understood by {@link restPropertyValue}. Extension
   * owners with their own rest source use a key their consumer resolves;
   * the builtin lookup answers the keys it knows and returns null else.
   */
  readonly restSource: string
  /** Where sampled values are delivered, e.g. `'nodeVisibility'`. */
  readonly overlayDestination: string
  /**
   * True when one lane affects every consumer of a shared target (all
   * material properties). Callers warn with the affected part count —
   * see {@link materialConsumerPartIds} — before shared edits.
   */
  readonly sharedScope?: boolean
}

/** Immutable registry keyed by target kind + property. */
export type PropertyRegistry = ReadonlyMap<string, PropertyDescriptor>

/** Registry key for one target-kind/property pair. */
export function propertyRegistryKey(
  targetKind: string,
  property: string,
): string {
  return JSON.stringify([targetKind, property])
}

/**
 * The built-in M02 allowlist. Node visibility is stepped; material
 * emission, opacity and tint are continuous and shared by every face
 * bound to the material.
 */
export const BUILT_IN_PROPERTY_DESCRIPTORS: readonly PropertyDescriptor[] = [
  {
    targetKind: 'node',
    property: 'visible',
    valueKind: 'boolean',
    interpolation: 'stepped',
    unit: 'visibility',
    restSource: 'document-node-default-visible',
    overlayDestination: 'nodeVisibility',
  },
  {
    targetKind: 'material',
    property: 'emissiveStrength',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'multiplier',
    min: 0,
    max: 32,
    restSource: 'material-emissive-strength',
    overlayDestination: 'materialEmissiveStrength',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'emissive',
    valueKind: 'rgb',
    interpolation: 'linear',
    unit: 'linear-rgb',
    min: 0,
    max: 1,
    rgbEncoding: 'linear',
    restSource: 'material-emissive',
    overlayDestination: 'materialEmissive',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'opacity',
    valueKind: 'scalar',
    interpolation: 'linear',
    unit: 'opacity',
    min: 0,
    max: 1,
    restSource: 'material-opacity',
    overlayDestination: 'materialOpacity',
    sharedScope: true,
  },
  {
    targetKind: 'material',
    property: 'tint',
    valueKind: 'rgb',
    interpolation: 'linear',
    unit: 'linear-rgb',
    min: 0,
    max: 1,
    rgbEncoding: 'linear',
    restSource: 'material-map-tint',
    overlayDestination: 'materialTint',
    sharedScope: true,
  },
]

function validateDescriptor(descriptor: PropertyDescriptor): void {
  const label = `${descriptor.targetKind}.${descriptor.property}`
  if (
    typeof descriptor.property !== 'string' ||
    descriptor.property.trim().length === 0
  ) {
    throw new Error('Property descriptor needs a non-empty property name')
  }
  if (descriptor.interpolation === 'stepped') {
    if (descriptor.valueKind !== 'boolean' && descriptor.valueKind !== 'enum') {
      throw new Error(
        `Property "${label}" is stepped but its value kind "${descriptor.valueKind}" is continuous`,
      )
    }
  } else if (
    descriptor.valueKind !== 'scalar' &&
    descriptor.valueKind !== 'rgb'
  ) {
    throw new Error(
      `Property "${label}" interpolates but its value kind "${descriptor.valueKind}" is discrete`,
    )
  }
  if (
    descriptor.min !== undefined &&
    !Number.isFinite(descriptor.min)
  ) {
    throw new Error(`Property "${label}" has a non-finite minimum`)
  }
  if (
    descriptor.max !== undefined &&
    !Number.isFinite(descriptor.max)
  ) {
    throw new Error(`Property "${label}" has a non-finite maximum`)
  }
  if (
    descriptor.min !== undefined &&
    descriptor.max !== undefined &&
    descriptor.min > descriptor.max
  ) {
    throw new Error(`Property "${label}" has a minimum above its maximum`)
  }
  if (descriptor.valueKind === 'enum') {
    const values = descriptor.enumValues
    if (
      values === undefined ||
      values.length === 0 ||
      values.some((value) => typeof value !== 'string' || value.length === 0) ||
      new Set(values).size !== values.length
    ) {
      throw new Error(
        `Enum property "${label}" needs distinct non-empty enumValues`,
      )
    }
  } else if (descriptor.enumValues !== undefined) {
    throw new Error(`Property "${label}" declares enumValues without an enum codec`)
  }
  if (descriptor.rgbEncoding !== undefined && descriptor.valueKind !== 'rgb') {
    throw new Error(`Property "${label}" declares rgbEncoding without an RGB codec`)
  }
  if (typeof descriptor.overlayDestination !== 'string' || descriptor.overlayDestination.trim().length === 0) {
    throw new Error(`Property "${label}" needs an overlay destination`)
  }
  if (typeof descriptor.restSource !== 'string' || descriptor.restSource.trim().length === 0) {
    throw new Error(`Property "${label}" needs a rest source`)
  }
}

/**
 * Build a registry from the built-in allowlist plus extension descriptors
 * (e.g. light intensity, environment or VFX properties). Throws on a
 * duplicate or malformed descriptor rather than silently replacing one.
 */
export function createPropertyRegistry(
  extraDescriptors: readonly PropertyDescriptor[] = [],
  base: PropertyRegistry = PROPERTY_LANE_REGISTRY,
): PropertyRegistry {
  const registry = new Map(base)
  for (const descriptor of extraDescriptors) {
    validateDescriptor(descriptor)
    const key = propertyRegistryKey(descriptor.targetKind, descriptor.property)
    if (registry.has(key)) {
      throw new Error(
        `Duplicate property descriptor for ${descriptor.targetKind} target property "${descriptor.property}"`,
      )
    }
    registry.set(key, descriptor)
  }
  return registry
}

/** The built-in registry used when no extension registry is supplied. */
export const PROPERTY_LANE_REGISTRY: PropertyRegistry = (() => {
  const registry = new Map<string, PropertyDescriptor>()
  for (const descriptor of BUILT_IN_PROPERTY_DESCRIPTORS) {
    validateDescriptor(descriptor)
    registry.set(
      propertyRegistryKey(descriptor.targetKind, descriptor.property),
      descriptor,
    )
  }
  return registry
})()

/** The descriptor for one target kind + property, or undefined if unregistered. */
export function propertyDescriptorFor(
  targetKind: string,
  property: string,
  registry: PropertyRegistry = PROPERTY_LANE_REGISTRY,
): PropertyDescriptor | undefined {
  return registry.get(propertyRegistryKey(targetKind, property))
}

/**
 * Validate one key value against a descriptor codec and domain. Returns a
 * human-readable problem, or null when the value is acceptable.
 */
export function propertyValueProblem(
  descriptor: PropertyDescriptor,
  value: unknown,
): string | null {
  const label = `${descriptor.targetKind}.${descriptor.property}`
  switch (descriptor.valueKind) {
    case 'boolean':
      return typeof value === 'boolean'
        ? null
        : `expected a boolean value for ${label}`
    case 'enum':
      return typeof value === 'string' &&
        (descriptor.enumValues ?? []).includes(value)
        ? null
        : `expected one of ${(descriptor.enumValues ?? []).join(', ')} for ${label}`
    case 'scalar': {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        return `expected a finite number value for ${label}`
      }
      if (descriptor.min !== undefined && value < descriptor.min) {
        return `expected a value >= ${descriptor.min} for ${label}`
      }
      if (descriptor.max !== undefined && value > descriptor.max) {
        return `expected a value <= ${descriptor.max} for ${label}`
      }
      return null
    }
    case 'rgb': {
      if (!Array.isArray(value) || value.length !== 3) {
        return `expected an [r, g, b] triple value for ${label}`
      }
      const min = descriptor.min ?? Number.NEGATIVE_INFINITY
      const max = descriptor.max ?? Number.POSITIVE_INFINITY
      for (const channel of value) {
        if (
          typeof channel !== 'number' ||
          !Number.isFinite(channel) ||
          channel < min ||
          channel > max
        ) {
          return `expected finite RGB components in [${min}, ${max}] for ${label}`
        }
      }
      return null
    }
  }
}

/** Whether a value satisfies a descriptor's codec and domain. */
export function isPropertyValueValid(
  descriptor: PropertyDescriptor,
  value: unknown,
): boolean {
  return propertyValueProblem(descriptor, value) === null
}

/** Deep-copy one property value (RGB triples are cloned). */
export function clonePropertyValue(
  value: PropertyLaneValue,
): PropertyLaneValue {
  return Array.isArray(value) ? [value[0], value[1], value[2]] : value
}

/** Deep-copy one property lane without sharing key or RGB arrays. */
export function clonePropertyLane(lane: PropertyLane): PropertyLane {
  return {
    targetKind: lane.targetKind,
    targetId: lane.targetId,
    property: lane.property,
    keys: lane.keys.map(
      (key): PropertyLaneKey => ({
        frame: key.frame,
        value: clonePropertyValue(key.value),
        ...(key.easing === undefined ? {} : { easing: key.easing }),
      }),
    ),
  }
}

/** Deep-copy a property lane list. */
export function clonePropertyTracks(
  tracks: readonly PropertyLane[],
): PropertyLane[] {
  return tracks.map(clonePropertyLane)
}

/** Stable identity of one lane: target kind, target id and property. */
export function propertyTrackIdentity(lane: {
  readonly targetKind: string
  readonly targetId: string
  readonly property: string
}): string {
  return JSON.stringify([lane.targetKind, lane.targetId, lane.property])
}

function requireTargetId(targetId: string, role: string): void {
  if (typeof targetId !== 'string' || targetId.trim().length === 0) {
    throw new Error(`Cannot ${role} property track to an empty target id`)
  }
}

/**
 * Retarget every lane of one target (node/material rename or replacement)
 * onto a new stable id. Pure: the input lanes are not modified. Throws
 * when the destination already carries a lane for the same property, so a
 * remap can never silently merge two authored lanes into one.
 */
export function remapPropertyTrackTarget(
  tracks: readonly PropertyLane[],
  targetKind: PropertyTargetKind,
  fromTargetId: string,
  toTargetId: string,
): PropertyLane[] {
  requireTargetId(toTargetId, 'remap')
  const cloned = clonePropertyTracks(tracks)
  if (fromTargetId === toTargetId) {
    return cloned
  }
  const moving = cloned.filter(
    (lane) => lane.targetKind === targetKind && lane.targetId === fromTargetId,
  )
  const occupied = new Set(
    cloned
      .filter(
        (lane) =>
          lane.targetKind === targetKind && lane.targetId === toTargetId,
      )
      .map((lane) => lane.property),
  )
  for (const lane of moving) {
    if (occupied.has(lane.property)) {
      throw new Error(
        `Cannot remap ${targetKind} target "${fromTargetId}" property "${lane.property}" onto "${toTargetId}": that target already has the same property lane`,
      )
    }
  }
  return cloned.map((lane) =>
    lane.targetKind === targetKind && lane.targetId === fromTargetId
      ? { ...lane, targetId: toTargetId }
      : lane,
  )
}

/**
 * Copy one target's lanes onto a new target id (node/material duplication).
 * Throws when the destination already carries any of the same properties.
 */
export function duplicatePropertyTracksForTarget(
  tracks: readonly PropertyLane[],
  targetKind: PropertyTargetKind,
  fromTargetId: string,
  toTargetId: string,
): PropertyLane[] {
  requireTargetId(toTargetId, 'duplicate')
  const cloned = clonePropertyTracks(tracks)
  if (fromTargetId === toTargetId) {
    return cloned
  }
  const moving = cloned.filter(
    (lane) => lane.targetKind === targetKind && lane.targetId === fromTargetId,
  )
  const occupied = new Set(
    cloned
      .filter(
        (lane) =>
          lane.targetKind === targetKind && lane.targetId === toTargetId,
      )
      .map((lane) => lane.property),
  )
  for (const lane of moving) {
    if (occupied.has(lane.property)) {
      throw new Error(
        `Cannot duplicate ${targetKind} target "${fromTargetId}" property "${lane.property}" onto "${toTargetId}": that target already has the same property lane`,
      )
    }
  }
  return [
    ...cloned,
    // Deep-clone so the copy shares no keys array or key object with the
    // source lane that stays in the result.
    ...moving.map((lane) =>
      clonePropertyLane({ ...lane, targetId: toTargetId }),
    ),
  ]
}

/** Drop every lane of one target (target deletion). Pure. */
export function removePropertyTracksForTarget(
  tracks: readonly PropertyLane[],
  targetKind: PropertyTargetKind,
  targetId: string,
): PropertyLane[] {
  return clonePropertyTracks(tracks).filter(
    (lane) => !(lane.targetKind === targetKind && lane.targetId === targetId),
  )
}

/**
 * Distinct ids of parts whose faces bind the named material, in document
 * order. A shared material lane affects every one of these parts; callers
 * surface this count before authoring shared edits.
 */
export function materialConsumerPartIds(
  document: Pick<ProjectDocument, 'parts'>,
  materialId: string,
): string[] {
  const partIds: string[] = []
  for (const part of document.parts) {
    if (
      part.mesh.faces.some((face) => (face.materialId ?? null) === materialId)
    ) {
      partIds.push(part.id)
    }
  }
  return partIds
}

function findNodeForRest(
  document: ProjectDocument,
  targetId: string,
  descriptor: PropertyDescriptor,
): PropertyLaneValue | null {
  if (descriptor.restSource !== 'document-node-default-visible') {
    return null
  }
  const exists =
    document.parts.some((part) => part.id === targetId) ||
    document.groups.some((group) => group.id === targetId)
  return exists ? true : null
}

/**
 * The authored (rest) value of one registered property, or null when the
 * target/property is unknown (missing lanes inherit it). Node visibility
 * has no document field, so its rest is visible. Material rests read the
 * record field the property overlays (`emissiveStrength` default 1,
 * `emissive` default black, `opacity` from the colour alpha, `tint` from
 * `mapTint` defaulting to identity); a missing material has no rest (null)
 * on every material property. Values are absolute: a lane key sets
 * the property, it never multiplies a zero rest value.
 */
export function restPropertyValue(
  document: ProjectDocument,
  targetKind: PropertyTargetKind,
  targetId: string,
  property: string,
  registry: PropertyRegistry = PROPERTY_LANE_REGISTRY,
): PropertyLaneValue | null {
  const descriptor = propertyDescriptorFor(targetKind, property, registry)
  if (descriptor === undefined) {
    return null
  }
  if (descriptor.singleton) {
    return targetId === PROJECT_PROPERTY_TARGET_ID
      ? restFromMaterialOrNode(document, descriptor, targetId)
      : null
  }
  if (targetKind === 'node') {
    return findNodeForRest(document, targetId, descriptor)
  }
  if (targetKind === 'material') {
    return restFromMaterialOrNode(document, descriptor, targetId)
  }
  return null
}

function restFromMaterialOrNode(
  document: ProjectDocument,
  descriptor: PropertyDescriptor,
  targetId: string,
): PropertyLaneValue | null {
  const material = (document.materials ?? []).find(
    (candidate) => candidate.id === targetId,
  )
  // A missing material has no rest value on any material property: the
  // field defaults below apply only to records that actually exist.
  if (material === undefined && descriptor.restSource.startsWith('material-')) {
    return null
  }
  switch (descriptor.restSource) {
    case 'material-emissive-strength':
      return material?.emissiveStrength ?? 1
    case 'material-emissive':
      return material?.emissive === undefined
        ? [0, 0, 0]
        : [...material.emissive]
    case 'material-opacity': {
      if (material === undefined) {
        return null
      }
      const alpha = material.color[3]
      return typeof alpha === 'number' && Number.isFinite(alpha)
        ? alpha / 255
        : null
    }
    case 'material-map-tint':
      return material?.mapTint === undefined
        ? [1, 1, 1]
        : [...material.mapTint]
    case 'document-node-default-visible': {
      const exists =
        document.parts.some((part) => part.id === targetId) ||
        document.groups.some((group) => group.id === targetId)
      return exists ? true : null
    }
    default:
      return null
  }
}

/** Options for resolving property lanes against a document. */
export interface ResolvePropertyTracksOptions {
  /** Registry to resolve descriptors against (defaults to built-ins). */
  readonly registry?: PropertyRegistry
  /**
   * Existence check for extension target kinds (light/environment/VFX…)
   * that have no document collection here. Node, material and singleton
   * project targets are checked against the document directly.
   */
  readonly targetExists?: (
    targetKind: PropertyTargetKind,
    targetId: string,
  ) => boolean
}

/** A property lane whose keys are normalized and checked for one clip. */
export interface ResolvedPropertyTrack {
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
  readonly descriptor: PropertyDescriptor
  /** Keys sorted by frame with cloned values; never empty. */
  readonly keys: readonly PropertyLaneKey[]
}

function targetExistsInDocument(
  document: ProjectDocument,
  descriptor: PropertyDescriptor,
  targetKind: PropertyTargetKind,
  targetId: string,
  options: ResolvePropertyTracksOptions,
): boolean {
  if (descriptor.singleton) {
    return targetId === PROJECT_PROPERTY_TARGET_ID
  }
  if (targetKind === 'node') {
    return (
      document.parts.some((part) => part.id === targetId) ||
      document.groups.some((group) => group.id === targetId)
    )
  }
  if (targetKind === 'material') {
    return (document.materials ?? []).some(
      (material) => material.id === targetId,
    )
  }
  return options.targetExists?.(targetKind, targetId) ?? false
}

function normalizedResolvedKeys(
  lane: PropertyLane,
  descriptor: PropertyDescriptor,
  endFrame: number,
): PropertyLaneKey[] {
  if (lane.keys.length === 0) {
    throw new Error(
      `Cannot resolve empty property track for ${lane.targetKind} target "${lane.targetId}" property "${lane.property}"`,
    )
  }
  const keys = lane.keys.map((key): PropertyLaneKey => {
    if (
      !Number.isSafeInteger(key.frame) ||
      key.frame < 0 ||
      key.frame > endFrame
    ) {
      throw new Error(
        `Property key frame ${key.frame} for ${lane.targetKind} target "${lane.targetId}" property "${lane.property}" is outside 0-${endFrame}`,
      )
    }
    const problem = propertyValueProblem(descriptor, key.value)
    if (problem !== null) {
      throw new Error(
        `Invalid property key at frame ${key.frame} for ${lane.targetKind} target "${lane.targetId}" property "${lane.property}": ${problem}`,
      )
    }
    const easing: PropertyKeyEasing | undefined = key.easing ?? undefined
    if (easing !== undefined) {
      if (easing !== 'linear' && easing !== 'eased') {
        throw new Error(
          `Property key easing for ${lane.targetKind} target "${lane.targetId}" property "${lane.property}" must be 'linear' or 'eased'`,
        )
      }
      if (descriptor.interpolation === 'stepped') {
        throw new Error(
          `Property key easing is incompatible with stepped property "${lane.property}" on ${lane.targetKind} target "${lane.targetId}"`,
        )
      }
    }
    return {
      frame: key.frame,
      value: clonePropertyValue(key.value),
      ...(easing === undefined ? {} : { easing }),
    }
  })
  keys.sort((left, right) => left.frame - right.frame)
  for (let index = 1; index < keys.length; index += 1) {
    if (keys[index].frame === keys[index - 1].frame) {
      throw new Error(
        `Property track for ${lane.targetKind} target "${lane.targetId}" property "${lane.property}" repeats frame ${keys[index].frame}`,
      )
    }
  }
  return keys
}

/**
 * Resolve a clip's property lanes against the document: descriptors must
 * be registered, targets must exist, keys must be in range with valid
 * finite values. The input clip is never modified.
 */
export function resolvePropertyTracks(
  document: ProjectDocument,
  clip: AnimationClip,
  options: ResolvePropertyTracksOptions = {},
): ResolvedPropertyTrack[] {
  const registry = options.registry ?? PROPERTY_LANE_REGISTRY
  const seen = new Set<string>()
  return (clip.propertyTracks ?? []).map((lane) => {
    const descriptor = propertyDescriptorFor(
      lane.targetKind,
      lane.property,
      registry,
    )
    if (descriptor === undefined) {
      throw new Error(
        `Cannot resolve property track for unregistered property "${lane.property}" on ${lane.targetKind} target "${lane.targetId}"`,
      )
    }
    if (
      typeof lane.targetId !== 'string' ||
      lane.targetId.trim().length === 0
    ) {
      throw new Error(
        `Cannot resolve property track for ${lane.targetKind} property "${lane.property}" with an empty target id`,
      )
    }
    if (!targetExistsInDocument(document, descriptor, lane.targetKind, lane.targetId, options)) {
      throw new Error(
        `Cannot resolve property track for unknown ${lane.targetKind} target "${lane.targetId}"`,
      )
    }
    const identity = propertyTrackIdentity(lane)
    if (seen.has(identity)) {
      throw new Error(
        `Duplicate property track for ${lane.targetKind} target "${lane.targetId}" property "${lane.property}"`,
      )
    }
    seen.add(identity)
    return {
      targetKind: lane.targetKind,
      targetId: lane.targetId,
      property: lane.property,
      descriptor,
      keys: normalizedResolvedKeys(lane, descriptor, clip.endFrame),
    }
  })
}

function clampDomain(
  descriptor: PropertyDescriptor,
  value: number,
): number {
  let clamped = value
  if (descriptor.min !== undefined) {
    clamped = Math.max(clamped, descriptor.min)
  }
  if (descriptor.max !== undefined) {
    clamped = Math.min(clamped, descriptor.max)
  }
  return clamped
}

function clampValue(
  descriptor: PropertyDescriptor,
  value: PropertyLaneValue,
): PropertyLaneValue {
  if (descriptor.valueKind === 'scalar' && typeof value === 'number') {
    return clampDomain(descriptor, value)
  }
  if (descriptor.valueKind === 'rgb' && Array.isArray(value)) {
    return [
      clampDomain(descriptor, value[0]),
      clampDomain(descriptor, value[1]),
      clampDomain(descriptor, value[2]),
    ]
  }
  return clonePropertyValue(value)
}

function lerpNumber(left: number, right: number, blend: number): number {
  return left + (right - left) * blend
}

/** sRGB channel in [0,1] to linear light (IEC 61966-2-1 transfer). */
export function srgbChannelToLinear(channel: number): number {
  const clamped = Math.min(Math.max(channel, 0), 1)
  return clamped <= 0.04045
    ? clamped / 12.92
    : Math.pow((clamped + 0.055) / 1.055, 2.4)
}

/** Linear-light channel in [0,1] back to sRGB. */
export function linearChannelToSrgb(channel: number): number {
  const clamped = Math.min(Math.max(channel, 0), 1)
  return clamped <= 0.0031308
    ? clamped * 12.92
    : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055
}

function interpolateRgb(
  descriptor: PropertyDescriptor,
  left: readonly [number, number, number],
  right: readonly [number, number, number],
  blend: number,
): [number, number, number] {
  if (descriptor.rgbEncoding === 'srgb') {
    const linear = left.map((channel, index) =>
      lerpNumber(
        srgbChannelToLinear(channel),
        srgbChannelToLinear(right[index]),
        blend,
      ),
    )
    return [
      linearChannelToSrgb(linear[0]),
      linearChannelToSrgb(linear[1]),
      linearChannelToSrgb(linear[2]),
    ]
  }
  // Linear-encoded values already live in linear light: interpolate there.
  return [
    lerpNumber(left[0], right[0], blend),
    lerpNumber(left[1], right[1], blend),
    lerpNumber(left[2], right[2], blend),
  ]
}

function easedBlend(blend: number, easing: PropertyKeyEasing | undefined): number {
  return easing === 'eased' ? blend * blend * (3 - 2 * blend) : blend
}

/**
 * Sample one resolved lane at an integer or fractional frame. Endpoint
 * keys clamp outside the keyed interval; stepped lanes hold the lower key
 * (the new value applies exactly at its frame); continuous lanes blend
 * between the surrounding keys and clamp to the descriptor domain.
 */
export function samplePropertyLaneValue(
  descriptor: PropertyDescriptor,
  keys: readonly PropertyLaneKey[],
  frame: number,
): PropertyLaneValue {
  if (!Number.isFinite(frame)) {
    throw new Error('Property sample frame must be a finite number')
  }
  if (keys.length === 0) {
    throw new Error('Cannot sample an empty property lane')
  }
  const first = keys[0]
  const last = keys[keys.length - 1]
  if (frame <= first.frame) {
    return clampValue(descriptor, first.value)
  }
  if (frame >= last.frame) {
    return clampValue(descriptor, last.value)
  }

  let low = 0
  let high = keys.length - 1
  while (low + 1 < high) {
    const middle = Math.floor((low + high) / 2)
    if (keys[middle].frame <= frame) {
      low = middle
    } else {
      high = middle
    }
  }
  const lower = keys[low]
  const upper = keys[high]
  if (frame === lower.frame) {
    return clampValue(descriptor, lower.value)
  }
  if (descriptor.interpolation === 'stepped') {
    return clonePropertyValue(lower.value)
  }

  const span = upper.frame - lower.frame
  const blend = easedBlend(
    span === 0 ? 0 : (frame - lower.frame) / span,
    lower.easing,
  )
  if (descriptor.valueKind === 'scalar') {
    return clampDomain(
      descriptor,
      lerpNumber(lower.value as number, upper.value as number, blend),
    )
  }
  if (descriptor.valueKind === 'rgb') {
    return clampValue(
      descriptor,
      interpolateRgb(
        descriptor,
        lower.value as readonly [number, number, number],
        upper.value as readonly [number, number, number],
        blend,
      ),
    )
  }
  // Discrete codecs are stepped by construction; this is unreachable for a
  // validated descriptor but keeps unvalidated hand-built tracks safe.
  return clonePropertyValue(lower.value)
}

/** One sampled property override, ready for a consumer to apply. */
export interface SampledPropertyEntry {
  readonly targetKind: PropertyTargetKind
  readonly targetId: string
  readonly property: string
  /** Absolute effective value at the sample frame (fresh RGB arrays). */
  readonly value: PropertyLaneValue
  /** Registry destination this override is delivered to. */
  readonly overlayDestination: string
}

/**
 * A clip's sampled property overrides at one frame. Plain JSON-safe data:
 * no Maps, functions or class instances, so worker messages and delivery
 * payloads carry it by structured clone or JSON unchanged.
 */
export interface SampledPropertyOverlay {
  readonly frame: number
  /** Overrides sorted by target kind, target id and property. */
  readonly values: readonly SampledPropertyEntry[]
}

/**
 * Sample resolved property tracks at a frame. Deterministic for repeated
 * and out-of-order seeks: the result depends only on the resolved keys and
 * the frame, never on call history, wall time or randomness.
 */
export function samplePropertyTracks(
  tracks: readonly ResolvedPropertyTrack[],
  frame: number,
): SampledPropertyOverlay {
  if (!Number.isFinite(frame)) {
    throw new Error('Property sample frame must be a finite number')
  }
  const values = tracks.map((track) => ({
    targetKind: track.targetKind,
    targetId: track.targetId,
    property: track.property,
    value: samplePropertyLaneValue(track.descriptor, track.keys, frame),
    overlayDestination: track.descriptor.overlayDestination,
  }))
  // Code-unit order (not locale-aware) so every worker sorts identically.
  const byCodeUnit = (left: string, right: string): number =>
    left < right ? -1 : left > right ? 1 : 0
  values.sort(
    (left, right) =>
      byCodeUnit(left.targetKind, right.targetKind) ||
      byCodeUnit(left.targetId, right.targetId) ||
      byCodeUnit(left.property, right.property),
  )
  return { frame, values }
}

/**
 * Resolve and sample a clip's property lanes against a document in one
 * call. Returns an overlay only; the base document is never mutated.
 */
export function sampleClipProperties(
  document: ProjectDocument,
  clip: AnimationClip,
  frame: number,
  options: ResolvePropertyTracksOptions = {},
): SampledPropertyOverlay {
  return samplePropertyTracks(resolvePropertyTracks(document, clip, options), frame)
}

/** The effective value for one lane identity in an overlay, if overridden. */
export function overlayPropertyValue(
  overlay: SampledPropertyOverlay,
  targetKind: PropertyTargetKind,
  targetId: string,
  property: string,
): PropertyLaneValue | undefined {
  const entry = overlay.values.find(
    (candidate) =>
      candidate.targetKind === targetKind &&
      candidate.targetId === targetId &&
      candidate.property === property,
  )
  return entry === undefined ? undefined : clonePropertyValue(entry.value)
}
