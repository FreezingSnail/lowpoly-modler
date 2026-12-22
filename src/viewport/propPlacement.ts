import { Quaternion, Vector3 } from 'three'
import type { Vec3 } from '../editor/document'
import type { PropInsertPlan } from '../editor/propInsert'
import { buildGroupLookup, createPartWorldMatrix } from '../scene/sceneMath'

export interface PlacementHit { point: Vec3; normal: Vec3 }

export function positionProp(plan: PropInsertPlan, hit: PlacementHit, degrees: number, align: boolean): PropInsertPlan {
  const up = new Vector3(0, 1, 0)
  const normal = new Vector3().copy(hit.normal).normalize()
  const rotation = new Quaternion().setFromAxisAngle(up, degrees * Math.PI / 180)
  if (align) rotation.premultiply(new Quaternion().setFromUnitVectors(up, normal))
  const original = plan.document.groups.find(g => g.id === plan.rootId)!
  const {x, y, z, w} = rotation.multiply(new Quaternion().copy(original.rotation))
  const root = {...original, rotation:{x,y,z,w}, position:{x:0,y:0,z:0}}
  const document = {...plan.document, groups: plan.document.groups.map(g => g === original ? root : g)}
  const lookup = buildGroupLookup(document)
  const min = new Vector3(Infinity, Infinity, Infinity)
  const max = new Vector3(-Infinity, -Infinity, -Infinity)
  const vertex = new Vector3()
  let support = Infinity
  for (const part of document.parts.slice(plan.base.parts.length)) {
    const matrix = createPartWorldMatrix(part, document, undefined, lookup)
    for (const v of part.mesh.vertices) {
      vertex.copy(v.position).applyMatrix4(matrix)
      min.min(vertex)
      max.max(vertex)
      support = Math.min(support, vertex.dot(normal))
    }
  }
  const center = min.add(max).multiplyScalar(.5)
  const delta = new Vector3().copy(hit.point).sub(center).addScaledVector(normal, center.dot(normal) - support)
  root.position = {x:delta.x, y:delta.y, z:delta.z}
  return {...plan, document}
}
