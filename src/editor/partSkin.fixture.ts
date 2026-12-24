/** Shared two-joint arm fixture for S3 skin persistence tests. */
import {
  createGroup, createPart, createProject,
  type PartRecord, type ProjectDocument,
} from './document'
import { applySkeletalConversion, planSkeletalConversion } from './skeletalRig'
import { applySkinBindPlan, planSkinBind } from './partSkin'
import type { SkinVertexWeightRowInput } from './skinDeformation'

const S45 = 0.7071067811865476

export function armPart(): PartRecord {
  return createPart({
    id: 'part-arm', name: 'Arm', parentGroupId: null,
    mesh: {
      vertices: [
        { id: 'v-base', position: { x: 1, y: 0, z: 0 } },
        { id: 'v-elbow', position: { x: 0, y: 1, z: 0 } },
        { id: 'v-tip', position: { x: 0, y: 2, z: 0 } },
        { id: 'v-side', position: { x: 1, y: 1, z: 0 } },
      ],
      faces: [
        { id: 'f-front', vertexIds: ['v-base', 'v-elbow', 'v-tip'], baseColor: [200, 180, 160, 255], textureId: null, slot: null, uvs: null },
        { id: 'f-seam', vertexIds: ['v-elbow', 'v-tip', 'v-side'], baseColor: [255, 255, 255, 255], textureId: null, slot: null, uvs: null },
      ],
    },
  })
}

export function armDocument(): ProjectDocument {
  const shoulder = createGroup({ id: 'g-shoulder', name: 'Shoulder' })
  const elbow = createGroup({ id: 'g-elbow', name: 'Elbow', parentGroupId: 'g-shoulder' })
  elbow.position = { x: 0, y: 1, z: 0 }
  elbow.pivot = { x: 0, y: 0.5, z: 0 }
  const doc = createProject({
    id: 'project-skin3', name: 'Skin Arm S3',
    groups: [shoulder, elbow],
    parts: [armPart()],
  })
  doc.clips = [{
    id: 'bend', name: 'Bend', endFrame: 24, loop: false,
    tracks: [
      { nodeId: 'g-elbow', keys: [
        { frame: 0, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: { x: 0, y: 1, z: 0 }, rotation: { x: 0, y: 0, z: S45, w: S45 } },
      ]},
      { nodeId: 'g-shoulder', keys: [
        { frame: 0, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
        { frame: 24, position: { x: 0, y: 0, z: 0 }, rotation: { x: 0, y: 0, z: 0, w: 1 } },
      ]},
    ],
  }]
  doc.sharedRig = applySkeletalConversion(doc, planSkeletalConversion(doc, { rootGroupId: 'g-shoulder' })).sharedRig
  return doc
}

export const armRows: SkinVertexWeightRowInput[] = [
  { vertexId: 'v-base', influences: [{ bindingName: 'shoulder', weight: 1 }] },
  { vertexId: 'v-elbow', influences: [{ bindingName: 'elbow', weight: 1 }] },
  { vertexId: 'v-tip', influences: [{ bindingName: 'shoulder', weight: 0.5 }, { bindingName: 'elbow', weight: 0.5 }] },
  { vertexId: 'v-side', influences: [{ bindingName: 'elbow', weight: 1 }] },
]

export function boundArmDocument(): ProjectDocument {
  const doc = armDocument()
  const plan = planSkinBind(doc, 'part-arm', armRows)
  return applySkinBindPlan(doc, plan)
}
