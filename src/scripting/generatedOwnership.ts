import type { ProceduralPackage } from './proceduralModel'
import type { ProjectDocument } from '../editor/document'

/** Versioned, bounded ownership record for generated component fields. */
export const GENERATED_OWNERSHIP_VERSION = 1 as const
export const GENERATED_OWNERSHIP_MAX_NODES = 512
export const GENERATED_OWNERSHIP_FIELDS = ['name', 'transform', 'color', 'vertices', 'faces'] as const
export type GeneratedField = typeof GENERATED_OWNERSHIP_FIELDS[number]
export type GeneratedOwnership = {
  version: typeof GENERATED_OWNERSHIP_VERSION
  modelKey: string
  instanceKey: string
  generatorVersion: string
  bindings: Record<string, string>
  baseline: Record<string, Partial<Record<GeneratedField, string>>>
}
export type GeneratedValue = unknown
export type RegenerationConflict = { key: string; field: GeneratedField | 'identity' | 'removal'; reason: string }
export type RegenerationPlan = { changes: Array<{ key: string; field: GeneratedField; value: GeneratedValue }>; preservedOverrides: Array<{ key: string; field: GeneratedField }>; conflicts: RegenerationConflict[]; nextBaseline: GeneratedOwnership['baseline']; noOp: boolean }

const keyPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as Record<string, unknown>)[k])}`).join(',')}}`
  return JSON.stringify(value) ?? 'null'
}
/** Stable field digest for drift comparison; not an authority/security token. */
export function generatedFieldSignature(value: unknown): string {
  const source = canonical(value)
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < source.length; i++) { hash ^= BigInt(source.charCodeAt(i)); hash = (hash * 0x100000001b3n) & 0xffffffffffffffffn }
  return hash.toString(16).padStart(16, '0')
}

/** Build the scene-side record from the values that were actually committed. */
export function createGeneratedOwnership(input: { modelKey: string; instanceKey: string; generatorVersion: string; bindings: Record<string, string>; values: Record<string, Partial<Record<GeneratedField, unknown>>> }): GeneratedOwnership {
  const keys = Object.keys(input.bindings)
  if (!keyPattern.test(input.modelKey) || !keyPattern.test(input.instanceKey) || !keyPattern.test(input.generatorVersion)) throw Error('invalid generated identity')
  if (!keys.length || keys.length > GENERATED_OWNERSHIP_MAX_NODES || keys.some(k => !keyPattern.test(k)) || new Set(Object.values(input.bindings)).size !== keys.length || Object.values(input.bindings).some(id => !keyPattern.test(id))) throw Error('invalid generated bindings')
  if (keys.some(k => !input.values[k])) throw Error('missing generated baseline values')
  const baseline: GeneratedOwnership['baseline'] = {}
  for (const key of keys) {
    baseline[key] = {}
    for (const field of GENERATED_OWNERSHIP_FIELDS) {
      const value = input.values[key][field]
      if (value !== undefined) baseline[key][field] = generatedFieldSignature(value)
    }
    if (!Object.keys(baseline[key]).length) throw Error(`empty baseline for ${key}`)
  }
  return { version: GENERATED_OWNERSHIP_VERSION, modelKey: input.modelKey, instanceKey: input.instanceKey, generatorVersion: input.generatorVersion, bindings: { ...input.bindings }, baseline }
}

/** Build ownership baselines from the actual candidate document after create. */
export function createGeneratedOwnershipFromCommittedDocument(pkg: ProceduralPackage, document: ProjectDocument): GeneratedOwnership {
  const values = readGeneratedValuesFromDocument(document, pkg.logicalIds)
  return createGeneratedOwnership({ modelKey: pkg.modelKey, instanceKey: pkg.instanceKey, generatorVersion: pkg.generatorVersion, bindings: pkg.logicalIds, values })
}

/** Read the same normalized fields used for baselines from live document nodes. */
export function readGeneratedValuesFromDocument(document: ProjectDocument, bindings: Record<string, string>): Record<string, Partial<Record<GeneratedField, unknown>>> {
  const values: Record<string, Partial<Record<GeneratedField, unknown>>> = {}
  for (const [key, id] of Object.entries(bindings)) {
    const group = document.groups.find(node => node.id === id)
    const part = document.parts.find(node => node.id === id)
    if (!group && !part) continue
    const node = group ?? part!
    const fields: Partial<Record<GeneratedField, unknown>> = {
      name: node.name,
      transform: { position: node.position, rotation: node.rotation, scale: node.scale, pivot: node.pivot },
    }
    if (part) {
      const indexByVertexId = new Map(part.mesh.vertices.map((vertex, index) => [vertex.id, index]))
      fields.vertices = part.mesh.vertices.map(vertex => [vertex.position.x, vertex.position.y, vertex.position.z])
      fields.faces = part.mesh.faces.map(face => face.vertexIds.map(id => indexByVertexId.get(id) ?? -1))
      fields.color = part.mesh.faces.map(face => face.baseColor)
    }
    values[key] = fields
  }
  return values
}

export function validateGeneratedOwnership(value: unknown): value is GeneratedOwnership {
  if (!value || typeof value !== 'object') return false
  const r = value as Partial<GeneratedOwnership>
  if (r.version !== GENERATED_OWNERSHIP_VERSION || ![r.modelKey, r.instanceKey, r.generatorVersion].every(k => typeof k === 'string' && keyPattern.test(k))) return false
  if (!r.bindings || typeof r.bindings !== 'object' || !r.baseline || typeof r.baseline !== 'object') return false
  const keys = Object.keys(r.bindings)
  return keys.length > 0 && keys.length <= GENERATED_OWNERSHIP_MAX_NODES && keys.every(k => keyPattern.test(k) && keyPattern.test(r.bindings![k]) && !!r.baseline![k] && Object.entries(r.baseline![k]!).every(([field, sig]) => GENERATED_OWNERSHIP_FIELDS.includes(field as GeneratedField) && typeof sig === 'string' && /^[0-9a-f]{16}$/.test(sig))) && new Set(Object.values(r.bindings)).size === keys.length && Object.keys(r.baseline).every(k => keys.includes(k))
}

/** Advance the recorded generator baseline after a conflict-free commit. */
export function advanceGeneratedOwnership(ownership: GeneratedOwnership, plan: RegenerationPlan, bindings: Record<string, string>, generatorVersion = ownership.generatorVersion): GeneratedOwnership {
  if (!validateGeneratedOwnership(ownership) || plan.conflicts.length) throw Error('cannot advance ownership after an invalid or conflicted plan')
  const next = { version: GENERATED_OWNERSHIP_VERSION, modelKey: ownership.modelKey, instanceKey: ownership.instanceKey, generatorVersion, bindings: { ...bindings }, baseline: plan.nextBaseline }
  if (!validateGeneratedOwnership(next)) throw Error('invalid next generated ownership')
  return next
}

/** Pure three-way field planner. It never mutates inputs or performs deletes. */
export function planGeneratedRegeneration(input: { ownership: GeneratedOwnership; current: Record<string, Partial<Record<GeneratedField, GeneratedValue>>>; desired: Record<string, Partial<Record<GeneratedField, GeneratedValue>>>; removalSafety?: Record<string, { edited?: boolean; referenced?: boolean; painted?: boolean; bound?: boolean }> }): RegenerationPlan {
  const { ownership, current, desired } = input
  const conflicts: RegenerationConflict[] = [], changes: RegenerationPlan['changes'] = [], preservedOverrides: RegenerationPlan['preservedOverrides'] = []
  const nextBaseline: GeneratedOwnership['baseline'] = {}
  if (!validateGeneratedOwnership(ownership as unknown)) return { changes, preservedOverrides, conflicts: [{ key: String((ownership as unknown as { instanceKey?: unknown })?.instanceKey ?? ''), field: 'identity', reason: 'ownership record is invalid or has a missing/corrupt baseline' }], nextBaseline, noOp: false }
  const oldKeys = Object.keys(ownership.bindings), desiredKeys = Object.keys(desired)
  for (const key of desiredKeys) if (!keyPattern.test(key)) conflicts.push({ key, field: 'identity', reason: 'invalid logical key' })
  for (const key of oldKeys) if (!desiredKeys.includes(key)) {
    const safety = input.removalSafety?.[key]
    if (!safety || Object.values(safety).some(Boolean)) conflicts.push({ key, field: 'removal', reason: !safety ? 'removal safety is unknown' : 'removed node is edited, referenced, painted or bound' })
  }
  for (const key of desiredKeys) {
    const baseline = ownership.baseline[key]
    const live = current[key]
    nextBaseline[key] = {}
    if (!baseline && !live) {
      for (const field of GENERATED_OWNERSHIP_FIELDS) {
        const next = desired[key][field]
        if (next !== undefined) { changes.push({ key, field, value: next }); nextBaseline[key][field] = generatedFieldSignature(next) }
      }
      continue
    }
    if (!baseline || !live) { conflicts.push({ key, field: 'identity', reason: 'ownership baseline or live binding is missing' }); continue }
    for (const field of GENERATED_OWNERSHIP_FIELDS) {
      const next = desired[key][field]
      if (next === undefined) continue
      const priorSignature = baseline[field]
      if (!priorSignature || live[field] === undefined) { conflicts.push({ key, field, reason: 'field baseline or live value is missing' }); continue }
      const liveChanged = generatedFieldSignature(live[field]) !== priorSignature
      const desiredChanged = generatedFieldSignature(next) !== priorSignature
      if (!liveChanged && desiredChanged) changes.push({ key, field, value: next })
      else if (liveChanged && !desiredChanged) preservedOverrides.push({ key, field })
      else if (liveChanged && desiredChanged && generatedFieldSignature(live[field]) !== generatedFieldSignature(next)) conflicts.push({ key, field, reason: 'live and generator changed the field differently' })
      nextBaseline[key][field] = generatedFieldSignature(next)
    }
  }
  return { changes, preservedOverrides, conflicts, nextBaseline, noOp: changes.length === 0 && conflicts.length === 0 }
}
