/**
 * S5 pure helpers for the bundled skeletal-model Godot probe: parse the
 * probe marker line and evaluate deformed points against the analytic
 * S2 expectations (tolerances per godotWorkflowFixture: 1 mm points).
 */

export const SKELETAL_MODEL_EXPECTED = Object.freeze({
  boneNames: ['shoulder', 'elbow'],
  // 50/50 blended tip, elbow-only side vertex, shoulder-only base vertex.
  tipRest: [0, 2, 0],
  tipBent: [-0.5, 1.5, 0], // +90° elbow at 1 s
  sideRest: [1, 1, 0],
  sideMid: [Math.SQRT1_2, 1 + Math.SQRT1_2, 0], // 45° at 0.5 s
  sideBent: [0, 2, 0],
  baseRest: [1, 0, 0],
  baseBent: [1, 0, 0],
  cuffRest: [0, 0.75, 0],
  cuffBent: [0.25, 1, 0],
  tolerance: 1e-3,
})

export function parseGodotSkeletalModel(stdout) {
  const marker = 'GODOT_SKELETAL_MODEL_JSON:'
  let found = null
  for (const line of String(stdout ?? '').split(/\r?\n/u)) {
    const i = line.indexOf(marker)
    if (i !== -1) found = line.slice(i + marker.length).trim()
  }
  if (!found) return null
  try {
    const p = JSON.parse(found)
    return p && typeof p === 'object' ? p : null
  } catch {
    return null
  }
}

function vecNear(a, b, tol) {
  return (
    Array.isArray(a) &&
    a.length === 3 &&
    a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) <= tol)
  )
}

/** Evaluate a parsed probe report. Returns {pass, failures, checks}. */
export function evaluateSkeletalModelReport(report) {
  const failures = []
  const checks = {}
  const tol = SKELETAL_MODEL_EXPECTED.tolerance
  const exp = SKELETAL_MODEL_EXPECTED
  if (report === null || typeof report !== 'object') {
    return { pass: false, failures: ['godot probe report missing/unparseable'], checks }
  }
  if (report.error) failures.push(`probe error: ${report.error}`)
  checks.boneNames = report.boneNames ?? null
  if (JSON.stringify(report.boneNames) !== JSON.stringify(exp.boneNames)) {
    failures.push(`boneNames=${JSON.stringify(report.boneNames)} want ${JSON.stringify(exp.boneNames)}`)
  }
  const tracks = report.trackPaths ?? []
  checks.trackPaths = tracks
  for (const joint of exp.boneNames) {
    if (!tracks.some((p) => String(p).endsWith(`:${joint}`) && String(p).includes('Skeleton3D'))) {
      failures.push(`no Skeleton3D:${joint} track in ${JSON.stringify(tracks)}`)
    }
  }
  if (Math.abs((report.clipDuration ?? -1) - 1) > 1e-3) {
    failures.push(`clipDuration=${report.clipDuration} want 1`)
  }
  const poses = report.poses ?? {}
  const at = (t, key) => poses[String(t)]?.[key]
  const expectPose = (t, key, want, label) => {
    const got = at(t, key)
    checks[`${label}@${t}s`] = got ?? null
    if (!vecNear(got, want, tol)) failures.push(`${label}@${t}s=${JSON.stringify(got)} want ${JSON.stringify(want)}`)
  }
  expectPose(0, 'tip', exp.tipRest, 'tip')
  expectPose(1, 'tip', exp.tipBent, 'tip')
  expectPose(0, 'side', exp.sideRest, 'side')
  expectPose(0.5, 'side', exp.sideMid, 'side')
  expectPose(1, 'side', exp.sideBent, 'side')
  expectPose(1, 'base', exp.baseBent, 'base')
  expectPose(0, 'cuff', exp.cuffRest, 'cuff')
  expectPose(1, 'cuff', exp.cuffBent, 'cuff')
  return { pass: failures.length === 0, failures, checks }
}
