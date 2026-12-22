import { compileProceduralModel, type ProceduralNode } from '../../src/scripting/proceduralModel'

const faces = [
  { loop: [0, 3, 2, 1] }, { loop: [4, 5, 6, 7] }, { loop: [0, 1, 5, 4] },
  { loop: [1, 2, 6, 5] }, { loop: [2, 3, 7, 6] }, { loop: [3, 0, 4, 7] },
]

export function box(key: string, name: string, parent: string, position: [number, number, number], size: [number, number, number], color: [number, number, number, number] = [120, 130, 145, 255]): ProceduralNode {
  const [x, y, z] = size.map(n => n / 2)
  return {
    kind: 'mesh', key, name, parent, transform: { position },
    vertices: [[-x,-y,-z],[x,-y,-z],[x,y,-z],[-x,y,-z],[-x,-y,z],[x,-y,z],[x,y,z],[-x,y,z]],
    faces: faces.map(f => ({ ...f, color })),
  }
}

export function compile(modelKey: string, nodes: ProceduralNode[]) {
  return compileProceduralModel({ modelKey, instanceKey: `${modelKey}-benchmark`, generatorVersion: '1', nodes })
}

export function helicalDrill(key: string, parent: string, position: [number, number, number], length: number): ProceduralNode {
  const turns = 3, around = 12, rings = 48, vertices: [number, number, number][] = [], drillFaces: Array<{ loop: number[]; color: [number, number, number, number] }> = []
  for (let ring = 0; ring <= rings; ring++) {
    const z = length * ring / rings
    for (let side = 0; side < around; side++) {
      const angle = side * Math.PI * 2 / around
      const phase = angle - z / length * turns * Math.PI * 2
      const radius = 0.2 + 0.09 * ((1 + Math.cos(phase)) / 2)
      vertices.push([radius * Math.cos(angle), radius * Math.sin(angle), z])
    }
  }
  for (let ring = 0; ring < rings; ring++) for (let side = 0; side < around; side++) {
    const next = (side + 1) % around
    const a = ring * around + side, b = ring * around + next, c = (ring + 1) * around + next, d = (ring + 1) * around + side
    const color: [number, number, number, number] = side % 3 === 0 ? [217, 176, 83, 255] : [155, 116, 56, 255]
    drillFaces.push({ loop: [a, b, c], color }, { loop: [a, c, d], color })
  }
  drillFaces.push({ loop: Array.from({ length: around }, (_, side) => around - side - 1), color: [155, 116, 56, 255] })
  drillFaces.push({ loop: Array.from({ length: around }, (_, side) => rings * around + side), color: [217, 176, 83, 255] })
  return { kind: 'mesh', key, name: 'Helical drill', parent, transform: { position }, vertices, faces: drillFaces }
}
