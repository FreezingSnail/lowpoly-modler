import { MeshoptSimplifier } from 'meshoptimizer/meshopt_simplifier.module.js'
import type { Face, PartRecord, Vec3 } from './document'

function edgeKey(a: string, b: string): string { return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}` }
function faceNormal(a: Vec3, b: Vec3, c: Vec3): Vec3 {
  const ab = { x: b.x - a.x, y: b.y - a.y, z: b.z - a.z }
  const ac = { x: c.x - a.x, y: c.y - a.y, z: c.z - a.z }
  return { x: ab.y * ac.z - ab.z * ac.y, y: ab.z * ac.x - ab.x * ac.z, z: ab.x * ac.y - ab.y * ac.x }
}
const dot = (a: Vec3, b: Vec3): number => a.x * b.x + a.y * b.y + a.z * b.z

function closedManifold(faces: readonly Face[]): boolean {
  const edges = new Map<string, Array<[string, string]>>()
  for (const face of faces) {
    if (face.vertexIds.length !== 3 || new Set(face.vertexIds).size !== 3) return false
    for (let i = 0; i < 3; i += 1) {
      const a = face.vertexIds[i], b = face.vertexIds[(i + 1) % 3]
      const key = edgeKey(a, b)
      const list = edges.get(key) ?? []
      list.push([a, b]); edges.set(key, list)
    }
  }
  for (const list of edges.values()) {
    if (list.length !== 2 || list[0][0] !== list[1][1] || list[0][1] !== list[1][0]) return false
  }
  if (!edges.size) return false
  const adjacent = new Map<string, string[]>()
  for (const [[a, b]] of edges.values()) {
    if (!adjacent.has(a)) adjacent.set(a, [])
    if (!adjacent.has(b)) adjacent.set(b, [])
    adjacent.get(a)!.push(b)
    adjacent.get(b)!.push(a)
  }
  const visited = new Set([faces[0].vertexIds[0]])
  for (const id of visited) for (const neighbor of adjacent.get(id)!) visited.add(neighbor)
  return visited.size === adjacent.size
}

function uniformSolid(part: PartRecord): boolean {
  const first = part.mesh.faces[0]
  if (!first || first.textureId !== null || first.slot !== null || first.uvs !== null) return false
  return part.mesh.faces.every((face) => face.textureId === null && face.slot === null && face.uvs === null &&
    face.baseColor.length === first.baseColor.length && face.baseColor.every((value, index) => value === first.baseColor[index]) &&
    face.materialId === first.materialId && face.smoothShading === first.smoothShading &&
    face.twoSided === first.twoSided && face.unlit === first.unlit &&
    face.alphaMode === first.alphaMode && face.alphaCutoff === first.alphaCutoff &&
    face.mapTint === undefined)
}

/** Conservative deterministic triangle reduction; unsafe or unsupported inputs are unchanged. */
export async function reduceSolidMesh(part: PartRecord, ratio: number): Promise<PartRecord> {
  const source = part.mesh
  if (source.faces.length > 8192 || source.vertices.length > 8192 || !uniformSolid(part)) return part
  const triangles = source.faces.flatMap(face => face.vertexIds.slice(2).map((id, index) => ({
    ...face, vertexIds: [face.vertexIds[0], face.vertexIds[index + 1], id],
  })))
  const originalTriangles = triangles.length
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1 || originalTriangles < 8 || originalTriangles > 16384 || !closedManifold(triangles)) return part
  const vertexIndex = new Map(source.vertices.map((vertex, index) => [vertex.id, index]))
  if (vertexIndex.size !== source.vertices.length || source.vertices.some((vertex) =>
    ![vertex.position.x, vertex.position.y, vertex.position.z].every(Number.isFinite))) return part
  const positions = new Float32Array(source.vertices.length * 3)
  source.vertices.forEach((vertex, index) => {
    positions[index * 3] = vertex.position.x
    positions[index * 3 + 1] = vertex.position.y
    positions[index * 3 + 2] = vertex.position.z
  })
  const indices = new Uint32Array(originalTriangles * 3)
  triangles.forEach((face, index) => face.vertexIds.forEach((id, corner) => {
    const value = vertexIndex.get(id)
    if (value === undefined) throw new Error('invalid-index')
    indices[index * 3 + corner] = value
  }))
  await MeshoptSimplifier.ready
  const target = 3 * Math.max(4, Math.floor(originalTriangles * ratio))
  const [simplified] = MeshoptSimplifier.simplify(indices, positions, 3, target, 0.03, ['LockBorder'])
  if (simplified.length >= indices.length || simplified.length < 12 || simplified.length % 3 !== 0) return part
  // Restrict this first reducer to shells with consistent orientation around
  // the centroid. Compare each new face against its incident vertex normals.
  const center = { x: 0, y: 0, z: 0 }
  for (const { position } of source.vertices) {
    center.x += position.x / source.vertices.length
    center.y += position.y / source.vertices.length
    center.z += position.z / source.vertices.length
  }
  const edges = new Map<string, Vec3>()
  const normals = source.vertices.map(() => ({ x: 0, y: 0, z: 0 }))
  const facing = (normal: Vec3, a: Vec3) =>
    Math.sign(dot(normal, { x: a.x - center.x, y: a.y - center.y, z: a.z - center.z }))
  let orientation = 0
  for (let i = 0; i < indices.length; i += 3) {
    const [a,b,c] = [indices[i], indices[i+1], indices[i+2]].map(id => source.vertices[id].position)
    const normal = faceNormal(a,b,c)
    for (let j = 0; j < 3; j++) {
      const key = edgeKey(String(indices[i+j]), String(indices[i+(j+1)%3]))
      const other = edges.get(key)
      if (other && dot(normal, other) < 0.7 * Math.sqrt(dot(normal, normal) * dot(other, other))) return part
      edges.set(key, normal)
    }
    if (i === 0) orientation = facing(normal, a)
    if (!orientation || facing(normal, a) !== orientation) return part
    for (const id of [indices[i], indices[i+1], indices[i+2]]) {
      const n = normals[id]
      n.x += normal.x
      n.y += normal.y
      n.z += normal.z
    }
  }
  const outputFaces: Face[] = []
  for (let index = 0; index < simplified.length; index += 3) {
    const ids = [simplified[index], simplified[index + 1], simplified[index + 2]]
    if (new Set(ids).size !== 3) return part
    const points = ids.map((id) => source.vertices[id]?.position)
    if (points.some((point) => point === undefined)) return part
    const normal = faceNormal(points[0]!, points[1]!, points[2]!)
    const lengthSq = dot(normal, normal)
    if (lengthSq <= 1e-20) return part
    if (facing(normal, points[0]) !== orientation || ids.some(id => dot(normal, normals[id]) <= 0)) return part
    outputFaces.push({ ...source.faces[0], id: `${part.id}-reduced-${index / 3}`, vertexIds: ids.map((id) => source.vertices[id].id) })
  }
  if (!closedManifold(outputFaces)) return part
  const used = new Set(outputFaces.flatMap((face) => face.vertexIds))
  return {
    ...part,
    mesh: {
      ...source,
      vertices: source.vertices.filter((vertex) => used.has(vertex.id)),
      faces: outputFaces,
    },
  }
}
