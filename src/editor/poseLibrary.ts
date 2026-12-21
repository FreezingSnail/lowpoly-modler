/** Project-native reusable pose subsets stored in assetExtras. */
import type { JsonRecord, ProjectDocument, Quaternion, Vec3 } from './document'
import { validateExtrasRecord } from './document'
import { evaluateSharedRigCompatibility } from './sharedRig'

const KEY = 'modlerPoseLibrary'
export interface PoseLibraryPose { binding: string; position: Vec3; rotation: Quaternion; scale: Vec3 }
export interface SavedPose { id: string; name: string; rigNamespace: string; poses: PoseLibraryPose[] }
interface LibraryData { version: 1; poses: SavedPose[] }

function libraryOf(document: ProjectDocument): LibraryData {
  const raw = document.assetExtras?.[KEY]
  if (raw === undefined || typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { version: 1, poses: [] }
  const data = raw as unknown as LibraryData
  if (data.version !== 1 || !Array.isArray(data.poses) || data.poses.some((pose) =>
    typeof pose !== 'object' || pose === null || typeof pose.id !== 'string' || typeof pose.name !== 'string'
    || typeof pose.rigNamespace !== 'string' || !Array.isArray(pose.poses)
    || pose.poses.some((item) => typeof item !== 'object' || item === null || typeof item.binding !== 'string'
      || !validVec(item.position) || !validVec(item.scale) || !validQuat(item.rotation)),
  )) throw new Error('Saved pose library is malformed.')
  return data
}

function validVec(value: unknown): value is Vec3 {
  return typeof value === 'object' && value !== null && ['x','y','z'].every((key) => Number.isFinite((value as Record<string, unknown>)[key]))
}
function validQuat(value: unknown): value is Quaternion {
  return typeof value === 'object' && value !== null && ['x','y','z','w'].every((key) => Number.isFinite((value as Record<string, unknown>)[key]))
}

export function savedPoses(document: ProjectDocument): readonly SavedPose[] {
  // Foreign extras must never prevent the editor from opening a project.
  try { return libraryOf(document).poses } catch { return [] }
}

export function capturePose(document: ProjectDocument, name: string, localPoses: ReadonlyMap<string, {position:Vec3; rotation:Quaternion; scale:Vec3}>, id = `pose-${Date.now().toString(36)}`, includeBindings?: ReadonlySet<string>): ProjectDocument {
  const rig = document.sharedRig
  if (rig === undefined) throw new Error('Declare a Shared Rig before saving a reusable pose.')
  if (evaluateSharedRigCompatibility(document)?.status !== 'compatible') {
    throw new Error('Refresh the shared rig before capturing this pose.')
  }
  const poses = rig.controls.flatMap((control) => {
    if (includeBindings !== undefined && !includeBindings.has(control.bindingName)) return []
    const pose = localPoses.get(control.groupId)
    return pose === undefined ? [] : [{ binding: control.bindingName, position: {...pose.position}, rotation: {...pose.rotation}, scale: {...pose.scale} }]
  })
  if (poses.length === 0) throw new Error('No shared rig controls have a pose to capture.')
  const library = libraryOf(document)
  const next = { version: 1 as const, poses: [...library.poses.filter((pose) => pose.id !== id), { id, name: name.trim() || 'Pose', rigNamespace: rig.exportNamespace, poses }] }
  const assetExtras = { ...document.assetExtras, [KEY]: next as unknown as JsonRecord[string] }
  if (validateExtrasRecord(assetExtras, 'assetExtras').length) {
    throw new Error('Pose library is full. Remove a pose or capture fewer controls.')
  }
  return { ...document, assetExtras }
}

export function removeSavedPose(document: ProjectDocument, id: string): ProjectDocument {
  const poses = libraryOf(document).poses.filter((pose) => pose.id !== id)
  const assetExtras = { ...document.assetExtras }
  if (poses.length) assetExtras[KEY] = { version: 1, poses } as unknown as JsonRecord[string]
  else delete assetExtras[KEY]
  return { ...document, assetExtras }
}

/** Reflects X in rig space; explicit counterpart pairs are symmetric binding names. */
export function mirrorPose(pose: SavedPose, counterparts: Readonly<Record<string, string>>): SavedPose {
  const source = new Map(pose.poses.map((entry) => [entry.binding, entry]))
  const result: PoseLibraryPose[] = []
  for (const entry of pose.poses) {
    const target = counterparts[entry.binding]
    if (target === undefined) continue
    if (counterparts[target] !== entry.binding) throw new Error(`Counterpart mapping for "${entry.binding}" is not symmetric.`)
    if (!source.has(target)) throw new Error(`Pose is missing mapped counterpart "${target}".`)
    const q = entry.rotation
    // S*R*S for S=diag(-1,1,1), in quaternion form.
    result.push({ binding: target, position: { x: -entry.position.x, y: entry.position.y, z: entry.position.z }, rotation: { x: q.x, y: -q.y, z: -q.z, w: q.w }, scale: {...entry.scale} })
  }
  return { ...pose, id: `${pose.id}-mirrored`, name: `${pose.name} mirrored`, poses: result }
}

export function resolvePoseBindings(document: ProjectDocument, pose: SavedPose): Map<string, PoseLibraryPose> {
  const rig = document.sharedRig
  if (rig === undefined || rig.exportNamespace !== pose.rigNamespace) throw new Error('Saved pose is incompatible with this rig.')
  const compatibility = evaluateSharedRigCompatibility(document)
  if (compatibility?.status === 'changed') throw new Error('Saved pose is incompatible with the current shared rig layout.')
  const byBinding = new Map(rig.controls.map((control) => [control.bindingName, control.groupId]))
  const updates = new Map<string, PoseLibraryPose>()
  for (const item of pose.poses) {
    const id = byBinding.get(item.binding)
    if (id === undefined) throw new Error(`Saved pose binding "${item.binding}" is not present in this rig.`)
    updates.set(id, item)
  }
  return updates
}

export function applySavedPose(document: ProjectDocument, pose: SavedPose): ProjectDocument {
  const updates = resolvePoseBindings(document, pose)
  return {
    ...document,
    groups: document.groups.map((group) => {
      const pose = updates.get(group.id)
      return pose === undefined ? group : { ...group, position: {...pose.position}, rotation: {...pose.rotation}, scale: {...pose.scale} }
    }),
  }
}
