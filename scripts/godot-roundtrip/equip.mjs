/**
 * M2 pure evaluation for equip-modules-on-one-Godot-actor probe
 * (lowpoly-modler-g833.17). Deterministic checks over the probe's
 * structured report: mid-clip equip preserves player time, two actors
 * sharing one library/source resource keep different gear, rejected
 * replacements preserve the previous item (classified by reason),
 * reversed bind order remaps by bone name, donor-free independence,
 * reload repeat, culling bounds finite/non-empty, node/resource counts.
 */

export const EQUIP_TOLERANCE = 2e-3
export const EQUIP_TIME_TOLERANCE = 1e-3

export const REJECT_REASONS = Object.freeze(['absent-bone', 'bad-inverse-bind', 'incompatible-slot', 'incompatible-parent', 'incompatible-anchor', 'incompatible-family'])

/** Expected bent (t=1s, elbow +90deg about Z) deformed tips per gear. */
export const GEAR_POINTS = Object.freeze({
  sleeve: Object.freeze({ tip: [0, 2, 0], tipBent: [-0.75, 1.25, 0] }),
  arm: Object.freeze({ tip: [0, 2, 0], tipBent: [-0.5, 1.5, 0] }),
})

export function parseGodotEquip(stdout) {
  const marker = 'GODOT_EQUIP_JSON:'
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

function vecNear(a, b, tol = EQUIP_TOLERANCE) {
  return Array.isArray(a) && a.length === 3 && a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) <= tol)
}

function near(a, b, tol = EQUIP_TIME_TOLERANCE) {
  return Number.isFinite(a) && Math.abs(a - b) <= tol
}

/** Classify an equip attempt report into pass/reject-reason/error. */
export function classifyEquipAttempt(attempt) {
  if (!attempt || typeof attempt !== 'object') return 'missing'
  if (attempt.ok === true) return 'ok'
  if (attempt.ok === false && REJECT_REASONS.includes(attempt.reason)) return attempt.reason
  return 'unclassified'
}

/**
 * Evaluate the full M2 report. Required sections (all must be present;
 * missing evidence fails by name, never passes):
 *  - actors: {A:{gear, playerTimeBefore/After, tip1s, rotationDeg,...},
 *             B:{...}} after mid-clip equips on one shared library
 *  - swaps: repeated equip log on A (all ok, gear alternates, time kept)
 *  - rejects: [{candidate, reason, preservedGear, tip1s}] for each of
 *             REJECT_REASONS; previous gear must remain equipped/deforming
 *  - reversed: {ok, tip1s} reversed-bind-order sleeve accepted + deforms
 *  - donorFree: {ok, tip1s} gear survives freeing its donor instance
 *  - reload: {ok, gear, tip1s} fresh instances re-equipped after reload
 *  - counts: {nodes, resources, skinResourceIdsDistinct...} snapshots
 *  - bounds: {gearAabbSize, finite} culling bounds of equipped gear
 */
export function evaluateEquipReport(report) {
  const failures = []
  const checks = {}
  if (report === null || typeof report !== 'object') {
    return { pass: false, failures: ['godot equip probe report missing/unparseable'], checks }
  }
  if (report.error) failures.push(`probe error: ${report.error}`)

  const checkGearDeforms = (label, gear, tip1s, tip0s) => {
    const spec = GEAR_POINTS[gear]
    checks[label] = { gear: gear ?? null, tip0s: tip0s ?? null, tip1s: tip1s ?? null }
    if (!spec) {
      failures.push(`${label}: unknown gear "${gear}"`)
      return
    }
    if (!vecNear(tip1s, spec.tipBent)) failures.push(`${label}: ${gear} tip@1s=${JSON.stringify(tip1s)} want ${JSON.stringify(spec.tipBent)}`)
    if (tip0s !== undefined && tip0s !== null && !vecNear(tip0s, spec.tip)) {
      failures.push(`${label}: ${gear} tip@0s=${JSON.stringify(tip0s)} want ${JSON.stringify(spec.tip)}`)
    }
  }

  // Two simultaneous actors, same source resource, different gear, mid-clip.
  const actors = report.actors ?? {}
  for (const id of ['A', 'B']) {
    const a = actors[id]
    if (!a) {
      failures.push(`actors.${id}: missing`)
      continue
    }
    if (!near(a.playerTimeAfter, a.playerTimeBefore)) {
      failures.push(`actors.${id}: player time not preserved across equip: before=${a.playerTimeBefore} after=${a.playerTimeAfter}`)
    }
    if (a.timeMeasuredImmediatelyAfterEquip !== true) failures.push(`actors.${id}: player time must be measured immediately after equip (before any re-seek)`) 
    if (Math.abs((a.rotationDeg1s ?? -1) - 90) > 0.2) failures.push(`actors.${id}: elbow rotation@1s=${a.rotationDeg1s} want 90`)
    checkGearDeforms(`actors.${id}`, a.gear, a.tip1s, a.tip0s)
  }
  if (actors.A && actors.B && actors.A.gear === actors.B.gear) {
    failures.push(`actors: A and B must wear different gear (both "${actors.A.gear}")`)
  }
  checks.sharedSourceResource = report.sharedSourceResource ?? null
  if (report.sharedSourceResource !== true) failures.push('sharedSourceResource: actors must be instances of the same loaded PackedScene resource')
  // Computed shared-source evidence (instance ids), not a literal flag.
  const sse = report.sharedSourceEvidence
  checks.sharedSourceEvidence = sse ?? null
  if (!sse) failures.push('sharedSourceEvidence: missing (must be computed from live resource instance ids)')
  else {
    if (sse.samePackedScene !== true) failures.push('sharedSourceEvidence: actors do not share one PackedScene instance')
    if (sse.packedSceneReloadSameInstance !== true) failures.push('sharedSourceEvidence: re-load of actor scene returned a different PackedScene instance')
    if (sse.sameLibrary !== true) failures.push('sharedSourceEvidence: actors do not share one AnimationLibrary instance')
    if (!Number.isInteger(sse.packedSceneInstanceId) || sse.packedSceneInstanceId === 0) failures.push('sharedSourceEvidence: packedSceneInstanceId missing')
    if (sse.aLibraryInstanceId !== sse.libraryInstanceId || sse.bLibraryInstanceId !== sse.libraryInstanceId) failures.push('sharedSourceEvidence: per-actor library instance ids differ from shared library id')
    if (sse.skinSharedBetweenActors !== false) failures.push('sharedSourceEvidence: per-actor skins must be independent (skinSharedBetweenActors must be false)')
    if (sse.aSkinInstanceId === sse.bSkinInstanceId) failures.push('sharedSourceEvidence: per-actor skin instance ids must differ')
  }
  // Family contract + rigid anchor/mount evidence.
  const fam = report.familyEvidence
  checks.familyEvidence = fam ?? null
  if (!fam) failures.push('familyEvidence: missing (anchor binding/kind + family layout digest required)')
  else {
    if (!fam.contractDigest) failures.push('familyEvidence: contract layoutDigest missing')
    if (fam.actorDigest !== fam.contractDigest) failures.push('familyEvidence: actor layout digest mismatch')
    if (fam.donorDigest !== fam.contractDigest) failures.push('familyEvidence: donor layout digest mismatch')
    const anchor = fam.anchor ?? {}
    if (!anchor.path || !anchor.kind || !anchor.anchorBinding) failures.push('familyEvidence: anchor contract must resolve path/kind/anchorBinding')
    if (!Array.isArray(anchor.kinds) || !anchor.kinds.includes('skin')) failures.push('familyEvidence: anchor kinds must include skin mount')
  }

  // Repeated swaps on A alternate gear, player time preserved each time.
  const swaps = report.swaps ?? []
  checks.swapCount = swaps.length
  if (swaps.length < 3) failures.push(`swaps: want >=3 repeated swaps, got ${swaps.length}`)
  let prevGear = null
  swaps.forEach((s, i) => {
    if (!s.ok) failures.push(`swaps[${i}]: equip rejected (${s.reason}): ${s.detail ?? ''}`)
    if (s.gear === prevGear) failures.push(`swaps[${i}]: gear did not alternate (still "${s.gear}")`)
    prevGear = s.gear
    if (!near(s.playerTimeAfter, s.playerTimeBefore)) failures.push(`swaps[${i}]: player time changed ${s.playerTimeBefore} -> ${s.playerTimeAfter}`)
    if (s.timeMeasuredImmediatelyAfterEquip !== true) failures.push(`swaps[${i}]: player time must be measured immediately after equip`)
    // Other actor (B) intact after EVERY A swap: gear/tip/rotation/time.
    const bs = s.bSnapshot
    if (!bs) failures.push(`swaps[${i}]: bSnapshot missing (other-actor intactness unverified)`)
    else {
      checkGearDeforms(`swaps[${i}].B`, bs.gear, bs.tip1s, bs.tip0s)
      if (Math.abs((bs.rotationDeg1s ?? -1) - 90) > 0.2) failures.push(`swaps[${i}].B: elbow rotation@1s=${bs.rotationDeg1s} want 90 (disturbed?)`)
      if (!near(bs.playerTimeAfter, bs.playerTimeBefore)) failures.push(`swaps[${i}].B: player time changed ${bs.playerTimeBefore} -> ${bs.playerTimeAfter} (disturbed?)`)
    }
  })

  // Rejected replacements preserve the previously equipped item.
  const rejects = report.rejects ?? []
  checks.rejectReasons = {}
  for (const reason of REJECT_REASONS) {
    const r = rejects.find((x) => x.candidate === reason)
    checks.rejectReasons[reason] = r ? classifyEquipAttempt(r) : null
    if (!r) {
      failures.push(`rejects: missing case for "${reason}"`)
      continue
    }
    if (r.ok !== false) failures.push(`rejects.${reason}: candidate must be rejected, got ok=${r.ok}`)
    const cls = classifyEquipAttempt(r)
    if (cls !== reason) failures.push(`rejects.${reason}: classified as "${cls}", want "${reason}" (${r.detail ?? 'no detail'})`)
    if (r.preservedGear !== r.expectedPreservedGear) {
      failures.push(`rejects.${reason}: previous gear lost (preserved=${r.preservedGear} want ${r.expectedPreservedGear})`)
    }
    checkGearDeforms(`rejects.${reason}`, r.preservedGear, r.tip1s, null)
    if (r.bGear !== undefined && r.bGear !== 'arm') failures.push(`rejects.${reason}: B gear disturbed (bGear=${r.bGear})`)
    if (r.bTip1s !== undefined) checkGearDeforms(`rejects.${reason}.B`, 'arm', r.bTip1s, null)
  }

  // Reversed local bind order: accepted via by-name remap, deforms right.
  const rev = report.reversed
  checks.reversed = rev ? { ok: rev.ok, reason: rev.reason ?? null } : null
  if (!rev) failures.push('reversed: missing')
  else {
    if (!rev.ok) failures.push(`reversed: rejected (${rev.reason}): ${rev.detail ?? ''}`)
    checkGearDeforms('reversed', 'sleeve', rev.tip1s, null)
  }

  // Donor independence: freeing the donor instance cannot invalidate gear.
  const donor = report.donorFree
  checks.donorFree = donor ? { ok: donor.ok } : null
  if (!donor) failures.push('donorFree: missing')
  else {
    if (!donor.ok) failures.push(`donorFree: equip failed (${donor.reason})`)
    if (donor.gearValidAfterFree !== true) failures.push('donorFree: equipped gear invalid after donor freed')
    if (donor.gearIsDonorMeshCopy !== true) failures.push('donorFree: equipped gear must be a copy extracted from the freed donor instance (instance ids must differ)')
    if (!(donor.donorMeshInstanceId > 0) || donor.equippedGearInstanceId === donor.donorMeshInstanceId) failures.push('donorFree: donor/equipped mesh instance ids missing or identical')
    checkGearDeforms('donorFree', 'sleeve', donor.tip1s, null)
  }

  // Freeing one actor leaves the other valid.
  const freeActor = report.freeActor
  checks.freeActor = freeActor ?? null
  if (!freeActor) failures.push('freeActor: missing (freeing one actor while the other remains must be verified)')
  else {
    if (freeActor.aValidAfterFree !== true) failures.push('freeActor: A invalid after B freed')
    if (freeActor.aGearAfterFree !== 'sleeve') failures.push(`freeActor: A gear after B freed=${freeActor.aGearAfterFree} want sleeve`)
    if (Math.abs((freeActor.aRotationDeg1sAfterFree ?? -1) - 90) > 0.2) failures.push(`freeActor: A rotation after B freed=${freeActor.aRotationDeg1sAfterFree} want 90`)
    checkGearDeforms('freeActor.A-after', 'sleeve', freeActor.aTip1sAfterFree, null)
  }

  // Reload: fresh instances from the same resources re-equip + play.
  const reload = report.reload
  checks.reload = reload ? { ok: reload.ok, gear: reload.gear ?? null } : null
  if (!reload) failures.push('reload: missing')
  else {
    if (!reload.ok) failures.push(`reload: equip failed (${reload.reason}): ${reload.detail ?? ''}`)
    checkGearDeforms('reload', reload.gear, reload.tip1s, null)
    if (!near(reload.playerTimeAfter, reload.playerTimeBefore)) {
      failures.push(`reload: player time not preserved ${reload.playerTimeBefore} -> ${reload.playerTimeAfter}`)
    }
    if (reload.timeMeasuredImmediatelyAfterEquip !== true) failures.push('reload: player time must be measured immediately after equip')
    if (reload.playedAfterReload !== true) failures.push('reload: playback after reload not verified')
    if (reload.persistedGearBeforeEquip !== 'sleeve') failures.push(`reload: persisted gear before re-equip=${reload.persistedGearBeforeEquip} want sleeve (disk round-trip)`)
    const ev = reload.evidence ?? {}
    checks.reloadEvidence = ev
    if (ev.packOk !== true || ev.saveOk !== true) failures.push('reload: pack/save to disk must succeed')
    if (ev.loadedFromDisk !== true) failures.push('reload: must load from disk via CACHE_MODE_REPLACE')
    if (ev.replaceDiffersFromOrig !== true) failures.push('reload: reloaded PackedScene must be a fresh instance (different instance id)')
    if (ev.replacePackedSceneInstanceId === ev.origPackedSceneInstanceId) failures.push('reload: reloaded PackedScene is the cached original instance')
  }

  // Counts: per-actor Skin resources distinct (no shared mutable skin),
  // node/resource snapshots present and sane (equip adds exactly the gear).
  const counts = report.counts ?? {}
  checks.counts = counts
  const nodesAfter = counts.nodesAfter ?? counts.nodes
  const resourcesAfter = counts.resourcesAfter ?? counts.resources
  if (!Number.isInteger(nodesAfter) || nodesAfter <= 0) failures.push(`counts: nodesAfter=${nodesAfter} must be a positive integer`)
  if (!Number.isInteger(resourcesAfter) || resourcesAfter <= 0) failures.push(`counts: resourcesAfter=${resourcesAfter} must be a positive integer`)
  if (counts.skinSharedBetweenActors === true || report.skinSharedBetweenActors === true || (counts.skinSharedBetweenActors === undefined && report.skinSharedBetweenActors === undefined)) failures.push(`counts: per-actor skins must be distinct resources (skinSharedBetweenActors=${counts.skinSharedBetweenActors ?? report.skinSharedBetweenActors})`)
  if (counts.gearChildren !== undefined && counts.gearChildren !== 1) failures.push(`counts: gearChildren=${counts.gearChildren} want exactly 1 (no leaked/duplicated gear)`)
  if (counts.gearChildrenAfterEquip !== undefined && counts.gearChildrenAfterEquip !== 1) failures.push(`counts: gearChildrenAfterEquip=${counts.gearChildrenAfterEquip} want exactly 1 (no leaked/duplicated gear)`)
  // Bounded counts across repeated swaps for BOTH actors: after the
  // initial equip, node/resource counts must not grow monotonically.
  const hist = report.countsHistory ?? []
  checks.countsHistory = hist
  if (!Array.isArray(hist) || hist.length < 5) failures.push(`countsHistory: want >=5 pre/post/repeated-swap snapshots for both actors, got ${Array.isArray(hist) ? hist.length : 'missing'}`)
  else {
    const post = hist.filter((h) => h.label !== 'preEquip' && h.label !== 'afterFreeingB')
    for (const who of ['A', 'B']) {
      const series = post.map((h) => h[who]).filter(Boolean)
      const nodes = series.map((c) => c.nodes)
      const resources = series.map((c) => c.resources)
      if (nodes.some((v, i) => i > 0 && v !== nodes[0])) failures.push(`countsHistory.${who}: node count changed across swaps/post states ${JSON.stringify(nodes)} (leak/growth?)`)
      if (resources.some((v, i) => i > 0 && v !== resources[0])) failures.push(`countsHistory.${who}: resource count changed across swaps/post states ${JSON.stringify(resources)} (leak/growth?)`)
      if (series.some((c) => c.gearChildren !== 1)) failures.push(`countsHistory.${who}: gearChildren must stay exactly 1 across swaps`)
    }
    const bGears = post.map((h) => h.B?.gear)
    if (bGears.some((g) => g !== 'arm')) failures.push(`countsHistory.B: gear changed across A swaps ${JSON.stringify(bGears)}`)
  }

  // Culling bounds of equipped gear: present, finite, non-empty.
  const bounds = report.bounds ?? {}
  checks.bounds = bounds
  const size = bounds.gearAabbSize
  if (!Array.isArray(size) || size.length !== 3 || size.some((v) => !Number.isFinite(v) || v <= 0)) {
    failures.push(`bounds: gearAabbSize=${JSON.stringify(size)} must be 3 finite positive values`)
  }

  return { pass: failures.length === 0, failures, checks }
}
