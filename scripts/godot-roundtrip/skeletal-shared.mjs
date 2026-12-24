/**
 * S6 pure evaluation for the shared skeletal-library Godot probe:
 * two model variants (arm + sleeve, different mesh ids/counts/weights,
 * same rig) play Bend from one imported mesh-free skin-declared
 * library; a renamed-bone library must report its mismatched binding
 * instead of remaining silently still.
 */

export const SHARED_CASES = Object.freeze([
  Object.freeze({
    label: 'arm+library',
    model: 'arm.glb',
    library: 'library.glb',
    expectMismatch: false,
    points: Object.freeze([
      Object.freeze({ name: 'tip', rest: [0, 2, 0], influences: [['shoulder', 0.5], ['elbow', 0.5]], bent: [-0.5, 1.5, 0] }),
      Object.freeze({ name: 'side', rest: [1, 1, 0], influences: [['elbow', 1]], bent: [0, 2, 0] }),
    ]),
  }),
  Object.freeze({
    label: 'sleeve+library',
    model: 'sleeve.glb',
    library: 'library.glb',
    expectMismatch: false,
    points: Object.freeze([
      Object.freeze({ name: 'tip', rest: [0, 2, 0], influences: [['shoulder', 0.25], ['elbow', 0.75]], bent: [-0.75, 1.25, 0] }),
      Object.freeze({ name: 'base', rest: [1, 0, 0], influences: [['shoulder', 1]], bent: [1, 0, 0] }),
    ]),
  }),
  Object.freeze({
    label: 'arm+renamed-library',
    model: 'arm.glb',
    library: 'library-renamed.glb',
    expectMismatch: true,
    mismatchBinding: 'elbow',
    points: Object.freeze([]),
  }),
  Object.freeze({
    label: 'arm+stripped-library',
    model: 'arm.glb',
    library: 'library-stripped.glb',
    expectMismatch: true,
    mismatchBinding: 'elbow',
    points: Object.freeze([]),
  }),
])

export const SHARED_TOLERANCE = 2e-3

/**
 * Full S0-approved importer gate for the real S6 run: recorded engine
 * 4.7.2, final post-rewrite sidecars for every library file, and the
 * AnimationPlayer optimizer observed off in the staged project.godot.
 * Every field (importer, fps 120, animation/import true, trimming
 * false, remove_immutable_tracks true, import_rest_as_RESET false)
 * must be present and correct — missing evidence fails by name.
 */
export function evaluateSkeletalSharedImporterGate(observed) {
  const failures = []
  const checks = {}
  const engine = String(observed?.engineVersion ?? '')
  const m = engine.match(/(\d+\.\d+\.\d+)/)
  checks.engineApproved = m !== null && m[1] === '4.7.2'
  if (!checks.engineApproved) failures.push(`unsupported engine "${engine || '(missing)'}": S6 profile verified on 4.7.2`)
  checks.optimizerEnabled = observed?.optimizerEnabled ?? null
  if (observed?.optimizerEnabled !== false) {
    failures.push(`AnimationPlayer optimizer not observed off: optimizerEnabled=${observed?.optimizerEnabled ?? '(missing)'}`)
  }
  const libs = observed?.libraries ?? {}
  const files = Object.keys(libs).sort()
  if (files.length === 0) failures.push('no observed library sidecars (post-rewrite importer evidence missing)')
  checks.libraries = {}
  for (const f of files) {
    const lib = libs[f] ?? {}
    const p = lib.params ?? {}
    const norm = (v) => (v === undefined || v === null ? null : String(v).replace(/^"|"$/gu, ''))
    const c = {
      importer: norm(lib.importer),
      fps: norm(p['animation/fps']),
      animationImport: norm(p['animation/import']),
      trimming: norm(p['animation/trimming']),
      removeImmutableTracks: norm(p['animation/remove_immutable_tracks']),
      importRestAsReset: norm(p['animation/import_rest_as_RESET']),
    }
    checks.libraries[f] = c
    if (c.importer !== 'animation_library') failures.push(`${f}: final importer is "${c.importer ?? '(missing)'}", want animation_library`)
    if (Number(c.fps) !== 120) failures.push(`${f}: animation/fps=${c.fps ?? '(missing)'}, want 120`)
    if (c.animationImport !== 'true') failures.push(`${f}: animation/import=${c.animationImport ?? '(missing)'}, want true`)
    if (c.trimming !== 'false') failures.push(`${f}: animation/trimming=${c.trimming ?? '(missing)'}, want false`)
    if (c.removeImmutableTracks !== 'true') failures.push(`${f}: animation/remove_immutable_tracks=${c.removeImmutableTracks ?? '(missing)'}, want true`)
    if (c.importRestAsReset !== 'false') failures.push(`${f}: animation/import_rest_as_RESET=${c.importRestAsReset ?? '(missing)'}, want false`)
  }
  return { pass: failures.length === 0, failures, checks }
}

export function parseGodotSkeletalShared(stdout) {
  const marker = 'GODOT_SKELETAL_SHARED_JSON:'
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

/**
 * Evaluate a probe report against SHARED_CASES. Positive cases must
 * resolve Skeleton3D:elbow tracks, rotate 90deg at 1s and deform the
 * sampled points to analytic bent positions. Negative (renamed /
 * stripped) cases pass only when the mismatch is *reported*: an error,
 * unresolved track, or a track naming the wrong binding — never a
 * silent pass with the joint simply not moving.
 */
export function evaluateSkeletalSharedReport(report, cases = SHARED_CASES) {
  const failures = []
  const checks = {}
  if (report === null || typeof report !== 'object') {
    return { pass: false, failures: ['godot shared-library probe report missing/unparseable'], checks }
  }
  if (report.error) failures.push(`probe error: ${report.error}`)
  const byLabel = new Map((report.cases ?? []).map((c) => [c.label, c]))
  for (const spec of cases) {
    const got = byLabel.get(spec.label)
    const prefix = `${spec.label}`
    if (!got) {
      failures.push(`${prefix}: missing probe case`)
      continue
    }
    checks[spec.label] = {
      trackPaths: got.trackPaths ?? null,
      resolved: got.resolved ?? null,
      rotationDeg: got.rotationDeg ?? null,
      error: got.error ?? null,
    }
    const tracks = got.trackPaths ?? []
    const namesElbow = tracks.some((p) => String(p).endsWith(':elbow'))
    if (spec.expectMismatch) {
      const reported =
        got.error !== null ||
        got.resolved === false ||
        tracks.some((p) => !String(p).endsWith(`:${spec.mismatchBinding}`)) ||
        (got.rotationDeg !== null && Math.abs(got.rotationDeg) <= 0.2 && !namesElbow)
      if (!reported || (namesElbow && got.resolved === true && Math.abs((got.rotationDeg ?? -1) - 90) <= 0.2)) {
        failures.push(
          `${prefix}: mismatched binding "${spec.mismatchBinding}" was not reported (tracks=${JSON.stringify(tracks)}, resolved=${got.resolved}, rotationDeg=${got.rotationDeg}) — joint must not remain silently still`,
        )
      }
      continue
    }
    if (got.error) failures.push(`${prefix}: ${got.error}`)
    if (JSON.stringify(got.boneNames) !== JSON.stringify(['shoulder', 'elbow'])) {
      failures.push(`${prefix}: boneNames=${JSON.stringify(got.boneNames)} want ["shoulder","elbow"]`)
    }
    if (!got.resolved) failures.push(`${prefix}: tracks unresolved: ${JSON.stringify(tracks)}`)
    if (!namesElbow) failures.push(`${prefix}: no Skeleton3D:elbow track in ${JSON.stringify(tracks)}`)
    if (Math.abs((got.clipDuration ?? -1) - 1) > 1e-3) {
      failures.push(`${prefix}: clipDuration=${got.clipDuration} want 1`)
    }
    if (Math.abs((got.rotationDeg ?? -1) - 90) > 0.2) {
      failures.push(`${prefix}: elbow rotation@1s=${got.rotationDeg} want 90`)
    }
    for (const point of spec.points) {
      const rest = got.points0?.[point.name]
      const bent = got.points1?.[point.name]
      if (!vecNear(rest, point.rest, SHARED_TOLERANCE)) {
        failures.push(`${prefix}: ${point.name}@0s=${JSON.stringify(rest)} want ${JSON.stringify(point.rest)}`)
      }
      if (!vecNear(bent, point.bent, SHARED_TOLERANCE)) {
        failures.push(`${prefix}: ${point.name}@1s=${JSON.stringify(bent)} want ${JSON.stringify(point.bent)}`)
      }
    }
  }
  return { pass: failures.length === 0, failures, checks }
}
