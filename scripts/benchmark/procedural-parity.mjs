export function compareNormalizedScenes(expected, actual) {
  const issues = []
  const index = scene => new Map((scene?.parts ?? []).map(part => [part.key, part]))
  const left = index(expected), right = index(actual)
  if (left.size !== right.size) issues.push(`part count differs: expected ${left.size}, got ${right.size}`)
  for (const [key, baseline] of left) {
    const candidate = right.get(key)
    if (!candidate) { issues.push(`${key}: missing part`); continue }
    for (const field of ['parentKey', 'transform', 'color', 'vertices', 'faces']) {
      if (JSON.stringify(baseline[field]) !== JSON.stringify(candidate[field])) issues.push(`${key}: ${field} differs`)
    }
  }
  for (const key of right.keys()) if (!left.has(key)) issues.push(`${key}: unexpected part`)
  return { passed: issues.length === 0, issues }
}

export function normalizeProceduralPackage(pkg) {
  const keys = Object.fromEntries(Object.entries(pkg.logicalIds ?? {}).map(([key, id]) => [id, key]))
  const parts = []
  for (const command of pkg.chunks?.flatMap(chunk => chunk.commands) ?? []) {
    const group = command.type === 'create-group'
    const key = keys[group ? command.groupId : command.partId]
    if (!key) throw Error('package command has no logical key')
    parts.push({
      key,
      parentKey: keys[group ? command.parentGroupId : command.parentGroupId] ?? null,
      transform: [command.position, command.rotation, command.scale],
      color: group ? null : command.faces.map(face => face.baseColor ?? null),
      vertices: group ? null : command.vertices,
      faces: group ? null : command.faces.map(face => face.indices),
    })
  }
  return { parts }
}

export function compareProceduralPackages(expected, actual) {
  return compareNormalizedScenes(normalizeProceduralPackage(expected), normalizeProceduralPackage(actual))
}
