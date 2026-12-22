import { MAX_BATCH_CHUNKS, MAX_BATCH_COMMANDS, MAX_STABLE_ID_LENGTH, STABLE_ID_PATTERN_SOURCE } from './editBatchDeclarations'
import type { AddMeshCommand, CreateGroupCommand, EditCommand, EditBatchChunk } from './editDsl'

export const PROCEDURAL_FORMAT = 'modler-generated-v1' as const
export type ProceduralTransform = { position?: [number, number, number]; rotation?: [number, number, number, number]; scale?: [number, number, number] }
export type ProceduralFace = { loop: number[]; color?: [number, number, number, number] }
export type ProceduralNode =
  | { kind: 'group'; key: string; name: string; parent?: string; transform?: ProceduralTransform; pivot?: [number, number, number] }
  | { kind: 'mesh'; key: string; name: string; parent: string; transform?: ProceduralTransform; vertices: [number, number, number][]; faces: ProceduralFace[] }
export type ProceduralPackage = { format: typeof PROCEDURAL_FORMAT; modelKey: string; instanceKey: string; generatorVersion: string; logicalIds: Record<string, string>; rootId: string; chunks: EditBatchChunk[] }
export type ProceduralDiagnostic = { key: string; path: string; message: string }

const validKey = (s: string) => typeof s === "string" && s.length > 0 && s.length <= MAX_STABLE_ID_LENGTH && new RegExp(STABLE_ID_PATTERN_SOURCE).test(s)
function transformFields(t?: ProceduralTransform) {
  const [px, py, pz] = t?.position ?? [0, 0, 0]
  const [rx, ry, rz, rw] = t?.rotation ?? [0, 0, 0, 1]
  const [sx, sy, sz] = t?.scale ?? [1, 1, 1]
  return { position: { x: px, y: py, z: pz }, rotation: { x: rx, y: ry, z: rz, w: rw }, scale: { x: sx, y: sy, z: sz } }
}
const idFor = (instance: string, key: string) => `gen-${instance}-${key}`

/** Compile a declarative, data-only graph into existing native v1 edit commands. */
export function compileProceduralModel(input: { modelKey: string; instanceKey: string; generatorVersion: string; nodes: ProceduralNode[] }): ProceduralPackage {
  const diagnostics: ProceduralDiagnostic[] = []
  for (const [key, value] of [['modelKey', input.modelKey], ['instanceKey', input.instanceKey], ['generatorVersion', input.generatorVersion]] as const) if (!validKey(value)) diagnostics.push({ key: value, path: key, message: 'must be a valid stable key' })
  const byKey = new Map<string, ProceduralNode>()
  for (const n of input.nodes) { if (!validKey(n.key)) diagnostics.push({ key: n.key, path: `nodes.${n.key}`, message: 'invalid logical key' }); if (byKey.has(n.key)) diagnostics.push({ key: n.key, path: `nodes.${n.key}`, message: 'duplicate logical key' }); byKey.set(n.key, n) }
  const ordered: ProceduralNode[] = [], visited = new Set<string>(), visiting = new Set<string>()
  const visit = (n: ProceduralNode) => { if (visited.has(n.key)) return; if (visiting.has(n.key)) { diagnostics.push({ key:n.key,path:`nodes.${n.key}.parent`,message:'parent cycle' }); return }; visiting.add(n.key); const p = n.parent; if (p) { const parent = byKey.get(p); if (!parent || parent.kind !== 'group') diagnostics.push({ key:n.key,path:`nodes.${n.key}.parent`,message:'parent must name a group' }); else visit(parent) }; visiting.delete(n.key); visited.add(n.key); ordered.push(n) }
  input.nodes.forEach(visit)
  const roots = ordered.filter(n => n.kind === 'group' && !n.parent)
  if (roots.length !== 1) diagnostics.push({ key: input.instanceKey, path: 'nodes', message: 'exactly one root group is required' })
  const ids: Record<string,string> = Object.create(null); for (const n of ordered) ids[n.key] = idFor(input.instanceKey,n.key)
  if (Object.values(ids).some(id => id.length > MAX_STABLE_ID_LENGTH)) diagnostics.push({ key: input.instanceKey,path:'logicalIds',message:'derived native id exceeds length limit' })
  const commands: EditCommand[] = []
  for (const n of ordered) {
    if (n.kind === 'group') {
      const c: CreateGroupCommand = { type:'create-group', groupId:ids[n.key], name:n.name, ...(n.parent ? { parentGroupId:ids[n.parent] } : {}), ...transformFields(n.transform) }
      commands.push(c)
    } else {
      if (!n.parent) diagnostics.push({ key:n.key, path:`nodes.${n.key}.parent`, message:'mesh requires a parent group' })
      const [x,y,z] = n.transform?.position ?? [0,0,0], [rx,ry,rz,rw] = n.transform?.rotation ?? [0,0,0,1], [sx,sy,sz] = n.transform?.scale ?? [1,1,1]
      const c: AddMeshCommand = { type:'add-mesh', partId:ids[n.key], name:n.name, parentGroupId:ids[n.parent], position:{x,y,z}, rotation:{x:rx,y:ry,z:rz,w:rw}, scale:{x:sx,y:sy,z:sz}, vertices:n.vertices, faces:n.faces.map(f=>({indices:f.loop,...(f.color ? {baseColor:f.color} : {})})) }
      commands.push(c)
    }
  }
  for (const node of ordered) {
    if (node.kind === 'group' && node.pivot) {
      const [x,y,z] = node.pivot
      commands.push({type:'set-group-pivot', groupId:ids[node.key], pivot:{x,y,z}})
    }
  }
  if (diagnostics.length) throw new Error(diagnostics.map(d=>`${d.path}: ${d.message}`).join('\n'))
  const chunks: EditBatchChunk[] = []; for (let i=0;i<commands.length;i+=MAX_BATCH_COMMANDS) chunks.push({commands:commands.slice(i,i+MAX_BATCH_COMMANDS)})
  if (chunks.length > MAX_BATCH_CHUNKS) throw new Error(`package exceeds ${MAX_BATCH_CHUNKS} command chunks`)
  return { format:PROCEDURAL_FORMAT, modelKey:input.modelKey, instanceKey:input.instanceKey, generatorVersion:input.generatorVersion, logicalIds:ids, rootId:ids[roots[0].key], chunks }
}
