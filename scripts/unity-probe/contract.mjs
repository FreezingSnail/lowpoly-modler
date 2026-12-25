/**
 * D6 (`lowpoly-modler-5pss.6.6`): pinned importer contract evaluator.
 *
 * Pure contract shared by the Unity batch-mode runner and the runnable
 * contract tests. It defines the glTF -> Unity handedness conversion, the
 * sidecar -> Unity Timeline mapping, marker dispatch parity, light fallback
 * loss reporting and prefab instance/LOD sharing, and evaluates a structured
 * report emitted by the C# editor probe template.
 *
 * This is contract/data evaluation only. It never fabricates host evidence:
 * a PASS here describes whether a supplied host report satisfies the pinned
 * contract, not whether Unity was installed or ran.
 */

import { UNITY_PROBE_PROFILE } from './profile.mjs'

const byString = (a, b) => (a < b ? -1 : a > b ? 1 : 0)

const cleanZero = (n) => (Object.is(n, -0) ? 0 : n)

/** glTF (+Y up, +Z toward viewer, right-handed) -> Unity (+Y up, +Z forward, left-handed). */
export function convertGlbPositionToUnity(position) {
  return {
    x: cleanZero(Number(position.x)),
    y: cleanZero(Number(position.y)),
    z: cleanZero(-Number(position.z)),
  }
}

/** Reflection across the XY plane: q' = (-x, -y, z, w). */
export function convertGlbQuaternionToUnity(rotation) {
  return {
    x: cleanZero(-Number(rotation.x)),
    y: cleanZero(-Number(rotation.y)),
    z: cleanZero(Number(rotation.z)),
    w: cleanZero(Number(rotation.w)),
  }
}

/** Rotate a vector by a unit XYZW quaternion (Unity's quaternion algebra). */
export function rotateByQuaternion(vector, q) {
  const tx = 2 * (q.y * vector.z - q.z * vector.y)
  const ty = 2 * (q.z * vector.x - q.x * vector.z)
  const tz = 2 * (q.x * vector.y - q.y * vector.x)
  return {
    x: vector.x + q.w * tx + (q.y * tz - q.z * ty),
    y: vector.y + q.w * ty + (q.z * tx - q.x * tz),
    z: vector.z + q.w * tz + (q.x * ty - q.y * tx),
  }
}

/** Unity camera forward is local +Z; glTF local -Z maps to Unity +Z. */
export function unityCameraForward(gltfRotation) {
  const q = convertGlbQuaternionToUnity(gltfRotation)
  return normalizeVec(rotateByQuaternion({ x: 0, y: 0, z: 1 }, q))
}

function normalizeVec(v) {
  const len = Math.hypot(v.x, v.y, v.z)
  return len > 0 ? { x: v.x / len, y: v.y / len, z: v.z / len } : { x: 0, y: 0, z: 1 }
}

export function angleDegrees(a, b) {
  const na = normalizeVec(a)
  const nb = normalizeVec(b)
  return (Math.acos(Math.min(1, Math.max(-1, na.x * nb.x + na.y * nb.y + na.z * nb.z))) * 180) / Math.PI
}

/** Converted camera aim error in degrees (0.1° tolerance from delivery.md). */
export function meanCameraAimErrorDegrees(cameras) {
  const errors = []
  for (const camera of cameras) {
    for (const key of camera.keys ?? []) {
      const eye = convertGlbPositionToUnity(key.position)
      const forward = unityCameraForward(key.rotation)
      const focus = (camera.focusKeys ?? []).find((f) => f.sourceFrame === key.sourceFrame)
        ?? (camera.focusKeys ?? []).find((f) => f.outputFrame === key.outputFrame)
      if (focus === undefined) continue
      const aim = convertGlbPositionToUnity(focus.aimPoint)
      const delta = { x: aim.x - eye.x, y: aim.y - eye.y, z: aim.z - eye.z }
      errors.push(angleDegrees(forward, delta))
    }
  }
  return errors.length === 0 ? 0 : Math.max(...errors)
}

/** Map D2/D3 cut spans + camera TRS/lens lanes to a Unity Timeline spec. */
export function mapSidecarToUnityTimeline(d2Sidecar, shotSidecar) {
  const spansRaw = shotSidecar?.cameraSelection?.spans ?? d2Sidecar?.cuts ?? []
  const spans = [...spansRaw]
    .map((s) => ({
      cutId: s.cutId,
      cameraId: s.cameraId,
      startFrame: s.outputFrame,
      endFrameExclusive: s.spanEndOutputFrameExclusive,
      terminalHold: s.terminalHold === true,
    }))
    .sort((a, b) => a.startFrame - b.startFrame || byString(a.cutId, b.cutId))

  const activeCameraAtFrame = (frame) => {
    const hit = spans.find((s) => s.startFrame <= frame && frame < s.endFrameExclusive)
    return hit === undefined ? null : hit.cameraId
  }

  const cameraLanes = (d2Sidecar?.clips ?? []).flatMap((clip) => (clip.cameraTracks ?? []).map((track) => ({
    cameraId: track.sourceId,
    runtimeName: track.runtimeName,
    keys: (track.keys ?? []).map((key) => ({
      outputFrame: key.outputFrame,
      positionUnity: convertGlbPositionToUnity(key.position),
      rotationUnity: convertGlbQuaternionToUnity(key.rotation),
      scale: key.scale,
    })),
  })))

  const lensKeys = (shotSidecar?.lens?.keys ?? (d2Sidecar?.clips ?? []).flatMap((c) => c.lensKeys ?? []))
    .map((k) => ({ ...k, fovDegreesUnityVertical: k.fovDegrees }))

  return {
    spans,
    controlClips: spans.map((s) => ({
      cutId: s.cutId,
      cameraId: s.cameraId,
      startFrame: s.startFrame,
      endFrameExclusive: s.endFrameExclusive,
      controlPlayableAsset: true,
    })),
    signalMarkers: (d2Sidecar?.events ?? []).map((e) => ({
      eventId: e.eventId,
      outputFrame: e.outputFrame,
      boundaryOrder: e.boundaryOrder,
      terminalHold: e.terminalHold === true,
      cutId: e.cutId,
      cameraId: e.cameraId,
    })),
    cameraLanes,
    lensKeys,
    activeCameraAtFrame,
  }
}

/** Events dispatched on one output tick, in deterministic boundary order. */
export function dispatchUnityMarkerEvents(events, outputFrame) {
  return (events ?? [])
    .filter((e) => e.outputFrame === outputFrame)
    .sort((a, b) => a.boundaryOrder - b.boundaryOrder || byString(a.eventId, b.eventId))
    .map((e) => e.eventId)
}

/** Ordered replay of marker dispatch for output ticks 0..durationFrames. */
export function expectedMarkerDispatchOrder(events, durationFrames) {
  const out = []
  for (let frame = 0; frame <= durationFrames; frame += 1) {
    for (const eventId of dispatchUnityMarkerEvents(events, frame)) {
      out.push({ outputFrame: frame, eventId })
    }
  }
  return out
}

/** Map D3 light/material sidecar to Unity lights and explicit fallback losses. */
export function mapLightFallbacksToUnity(shotSidecar) {
  const conversions = shotSidecar?.header?.conversions ?? {}
  const emittedLights = (shotSidecar?.lights ?? []).flatMap((light) => light.keys.map((key) => ({
    sourceId: light.sourceId,
    kind: light.kind,
    status: light.status,
    outputFrame: key.outputFrame,
    positionUnity: convertGlbPositionToUnity(key.position),
    rotationUnity: convertGlbQuaternionToUnity(key.rotation),
    rangeMeters: key.range,
    spotAngleDegrees: key.outerConeAngleDegrees === null ? null : key.outerConeAngleDegrees * 2,
    innerConeRatio: key.outerConeAngleDegrees && key.innerConeAngleDegrees !== null
      ? key.innerConeAngleDegrees / key.outerConeAngleDegrees
      : null,
    intensity: key.intensity,
    calibrationStatus: conversions.calibrationStatus ?? 'unverified',
  })))
  const unsupported = (shotSidecar?.unsupportedLights ?? []).map((record) => ({
    sourceId: record.sourceId,
    kind: record.kind,
    status: record.status,
    downgradedToPoint: record.downgradedToPoint,
    reason: record.reason,
  }))
  const omittedEffects = (shotSidecar?.effects ?? [])
    .filter((e) => e.status === 'omitted' || e.status === 'error')
    .map((e) => ({ feature: e.feature, status: e.status, sourceIds: e.sourceIds, reason: e.reason }))
  return {
    emittedLights,
    unsupported,
    losses: [
      ...unsupported.map((u) => ({ kind: 'unsupported-light', sourceId: u.sourceId, reason: u.reason })),
      ...omittedEffects.map((e) => ({ kind: 'omitted-effect', feature: e.feature, reason: e.reason })),
    ],
    silentDowngrades: unsupported.filter((u) => u.downgradedToPoint !== false).map((u) => u.sourceId),
    calibrationStatus: conversions.calibrationStatus ?? 'unverified',
    coneAngleUnit: conversions.targetConeAngleUnit ?? 'degrees',
    distanceUnit: conversions.targetDistanceUnit ?? 'metres',
  }
}

/** Map D4 prefab family manifest to Unity prefab asset + distinct instances. */
export function mapPrefabFamiliesToUnity(prefabIndex) {
  const families = prefabIndex?.families ?? []
  const instances = prefabIndex?.instances ?? []
  return {
    assetIds: [...new Set(instances.map((i) => i.assetId))].sort(byString),
    familyCount: families.length,
    instanceCount: instances.length,
    instanceRootIds: instances.map((i) => i.rootId),
    sharedAssetCount: new Set(instances.map((i) => i.assetId)).size,
    lodsByInstance: Object.fromEntries(instances.map((i) => [i.rootId, i.lodId])),
    socketsPreserved: families.every((f) => (f.sharedAsset?.sockets ?? []).length > 0),
    clipsPreserved: families.every((f) => (f.sharedAsset?.clips ?? []).length > 0),
  }
}

/** Derive the expected contract values from a synthetic fixture pack. */
export function expectedFromFixturePack(pack) {
  const d2 = pack.data['cinematic/runtime-bake.json']
  const shot = pack.data['cinematic/shot-camera-light.json']
  const prefabs = pack.data['prefabs/prefab-families.json']
  const timeline = mapSidecarToUnityTimeline(d2, shot)
  const lights = mapLightFallbacksToUnity(shot)
  const durationFrames = d2.sequence.duration.outputFrame
  return {
    retimeFrames: pack.retimeFrames,
    fps: pack.fps,
    durationFrames,
    meterRefUnity: { x: 0, y: 1, z: -2 },
    asymmetricMarkerUnity: { x: 0.3, y: 1.2, z: -2.7 },
    aimErrorDegrees: meanCameraAimErrorDegrees(shot.cameras),
    timeline,
    markerDispatch: expectedMarkerDispatchOrder(d2.events, durationFrames),
    lights,
    prefabs: mapPrefabFamiliesToUnity(prefabs),
    materialNames: (shot.materials ?? []).map((m) => m.name).sort(byString),
    activeCameraAtBoundary: timeline.spans.map((s) => ({
      frame: s.startFrame,
      cameraId: s.cameraId,
      nextFrameCameraId: timeline.activeCameraAtFrame(s.endFrameExclusive),
    })),
  }
}

function vecClose(a, b, tol) {
  return Boolean(a && b)
    && ['x', 'y', 'z'].every((axis) => Math.abs(Number(a[axis]) - Number(b[axis])) <= tol)
}

/**
 * Evaluate one C# probe report against the pinned contract.
 * Returns `{ pass, failures, checks }` with explicit missing-evidence failures.
 */
export function evaluateUnityProbeReport(report, expected) {
  const failures = []
  const checks = {}
  const tol = UNITY_PROBE_PROFILE.tolerances

  if (report === null || typeof report !== 'object') {
    return { pass: false, failures: ['Unity probe report missing or unparseable'], checks }
  }
  checks.status = report.status ?? null
  if (report.status !== 'PASS') failures.push(`probe status "${report.status ?? 'missing'}" is not PASS`)
  checks.variant = report.variant ?? null
  if (report.variant !== expected.variant) failures.push(`variant "${report.variant ?? 'missing'}" != "${expected.variant}"`)

  const versions = report.versions ?? {}
  checks.versions = versions
  for (const key of ['editor', 'importer', 'renderPipeline']) {
    if (typeof versions[key] !== 'string' || versions[key].trim() === '') {
      failures.push(`versions.${key} missing from host report`)
    }
  }
  if (typeof report.invocation !== 'string' || report.invocation.trim() === '') {
    failures.push('invocation missing from host report')
  }

  const cc = report.coordinateConversion ?? {}
  checks.coordinateConversion = cc
  if (!vecClose(cc.meterRefUnity, expected.meterRefUnity, tol.positionMeters)) {
    failures.push(`meter reference mismatch: ${JSON.stringify(cc.meterRefUnity)} != ${JSON.stringify(expected.meterRefUnity)}`)
  }
  if (cc.meterRefSource !== 'imported-transform') {
    failures.push(`meterRefUnity must be observed on an imported Unity Transform, got "${cc.meterRefSource ?? 'missing'}"`)
  }
  if (!vecClose(cc.asymmetricMarkerUnity, expected.asymmetricMarkerUnity, tol.positionMeters)) {
    failures.push(`asymmetric XYZ marker mismatch: ${JSON.stringify(cc.asymmetricMarkerUnity)} != ${JSON.stringify(expected.asymmetricMarkerUnity)}`)
  }
  if (cc.asymmetricMarkerSource !== 'imported-transform') {
    failures.push(`asymmetricMarkerUnity must be observed on an imported Unity Transform, got "${cc.asymmetricMarkerSource ?? 'missing'}"`)
  }
  if (!String(cc.importMethod ?? '').startsWith('GLTFast.GltfImport.Load')) {
    failures.push(`importMethod must resolve a glTFast Load overload, got "${cc.importMethod ?? 'missing'}"`)
  }
  if (cc.quaternionRule !== UNITY_PROBE_PROFILE.unityConventions.quaternionConversion) {
    failures.push('quaternion handedness rule missing or mismatched')
  }
  if (typeof cc.aimErrorDegrees !== 'number' || cc.aimErrorDegrees > tol.aimDegrees) {
    failures.push(`camera aim error ${cc.aimErrorDegrees ?? 'missing'}° > ${tol.aimDegrees}°`)
  }
  if (cc.framingPixelErrorStatus === 'MEASURED') {
    if (typeof cc.framingPixelError !== 'number' || cc.framingPixelError > tol.framingPixels) {
      failures.push(`framing error ${cc.framingPixelError ?? 'missing'} px > ${tol.framingPixels} px`)
    }
  } else if (cc.framingPixelErrorStatus !== 'UNAVAILABLE'
    || !(report.unsupportedCapabilities ?? []).some((c) => String(c).includes('rendered-framing-pixel-parity'))) {
    failures.push('framing parity status must be MEASURED (<=1 px) or explicitly UNAVAILABLE in unsupportedCapabilities')
  }

  const cs = report.cameraSelection ?? {}
  checks.cameraSelection = cs
  if (cs.timelineAssetCreated !== true) failures.push('Unity TimelineAsset was not created')
  if (cs.signalMarkers !== expected.timeline.signalMarkers.length) {
    failures.push(`signalMarkers ${cs.signalMarkers ?? 'missing'} != ${expected.timeline.signalMarkers.length}`)
  }
  const cameraByFrame = new Map()
  if (Array.isArray(cs.activeCameraByFrame)) {
    for (const entry of cs.activeCameraByFrame) cameraByFrame.set(entry.frame, entry.cameraId)
  } else if (cs.activeCameraByFrame && typeof cs.activeCameraByFrame === 'object') {
    for (const [frame, cameraId] of Object.entries(cs.activeCameraByFrame)) cameraByFrame.set(Number(frame), cameraId)
  }
  for (const boundary of expected.activeCameraAtBoundary) {
    const observed = cameraByFrame.get(boundary.frame)
    if (observed !== boundary.cameraId) {
      failures.push(`camera at frame ${boundary.frame}: ${observed ?? 'missing'} != ${boundary.cameraId}`)
    }
  }
  for (const span of expected.timeline.spans) {
    const clip = (cs.controlClips ?? []).find((c) => c.cutId === span.cutId)
    if (clip === undefined) failures.push(`missing Unity Timeline control clip for ${span.cutId}`)
    else if (clip.endFrameExclusive - clip.startFrame !== span.endFrameExclusive - span.startFrame) {
      failures.push(`control clip duration mismatch for ${span.cutId}`)
    }
  }

  const md = report.markerDispatch ?? {}
  checks.markerDispatch = md
  const observedOrder = (md.sequence ?? []).map((d) => ({ outputFrame: d.outputFrame, eventId: d.eventId }))
  if (JSON.stringify(observedOrder) !== JSON.stringify(expected.markerDispatch)) {
    failures.push(`marker dispatch order/count mismatch (${observedOrder.length} vs ${expected.markerDispatch.length})`)
  }
  if (md.duplicates !== 0 || md.missed !== 0) {
    failures.push(`marker dispatch parity failure: duplicates=${md.duplicates}, missed=${md.missed}`)
  }

  const materials = report.materials ?? {}
  checks.materials = materials
  const observedNames = [...(materials.names ?? [])].sort(byString)
  if (JSON.stringify(observedNames) !== JSON.stringify(expected.materialNames)) {
    failures.push(`material names mismatch: ${JSON.stringify(observedNames)} != ${JSON.stringify(expected.materialNames)}`)
  }
  if (!(materials.emissiveOpacitySampled === true)) failures.push('animated emissive/opacity sampling missing')
  const importedNames = [...(materials.importedMaterialNames ?? [])]
  if (importedNames.length === 0) {
    failures.push('importedMaterialNames missing: no observed Unity Renderer materials')
  } else if (expected.materialNames.length > 0 && !expected.materialNames.some((name) => importedNames.includes(name))) {
    failures.push(`importedMaterialNames ${JSON.stringify(importedNames)} do not include expected ${JSON.stringify(expected.materialNames)}`)
  }

  const prefabs = report.prefabs ?? {}
  checks.prefabs = prefabs
  if (prefabs.sharedAssetCount !== expected.prefabs.sharedAssetCount) {
    failures.push(`prefab shared asset count ${prefabs.sharedAssetCount ?? 'missing'} != ${expected.prefabs.sharedAssetCount}`)
  }
  if (prefabs.instanceCount !== expected.prefabs.instanceCount) {
    failures.push(`prefab instance count ${prefabs.instanceCount ?? 'missing'} != ${expected.prefabs.instanceCount}`)
  }
  if (JSON.stringify([...(prefabs.instanceRootIds ?? [])].sort(byString)) !== JSON.stringify([...expected.prefabs.instanceRootIds].sort(byString))) {
    failures.push('prefab instance root ids mismatch')
  }
  const observedLods = Array.isArray(prefabs.lodsByInstance)
    ? Object.fromEntries(prefabs.lodsByInstance.map((e) => [e.rootId, e.lodId]))
    : (prefabs.lodsByInstance ?? {})
  if (JSON.stringify(observedLods) !== JSON.stringify(expected.prefabs.lodsByInstance)) {
    failures.push('prefab LOD selection mismatch')
  }
  if (prefabs.sharedUnityPrefabAsset !== true) {
    failures.push('sharedUnityPrefabAsset false: imported instances do not share one Unity prefab asset')
  }

  const lf = report.lightFallbacks ?? {}
  checks.lightFallbacks = lf
  const expectedSpot = expected.lights.emittedLights[0]
  if ((lf.spotAngleDegrees ?? null) !== expectedSpot?.spotAngleDegrees) {
    failures.push(`spot outer cone conversion mismatch: ${lf.spotAngleDegrees ?? 'missing'}`)
  }
  if (expectedSpot !== undefined) {
    if (typeof lf.rangeMeters !== 'number' || Math.abs(lf.rangeMeters - expectedSpot.rangeMeters) > tol.positionMeters) {
      failures.push(`observed Unity Light.range ${lf.rangeMeters ?? 'missing'} != ${expectedSpot.rangeMeters} m`)
    }
    if (typeof lf.intensity !== 'number' || Math.abs(lf.intensity - expectedSpot.intensity) > tol.positionMeters) {
      failures.push(`observed Unity Light.intensity ${lf.intensity ?? 'missing'} != ${expectedSpot.intensity}`)
    }
  }
  if (lf.calibrationStatus !== 'unverified') failures.push('intensity calibration must be reported unverified without host measurement')
  const observedUnsupported = [...(lf.unsupported ?? [])].map((u) => u.sourceId).sort(byString)
  const expectedUnsupported = expected.lights.unsupported.map((u) => u.sourceId).sort(byString)
  if (JSON.stringify(observedUnsupported) !== JSON.stringify(expectedUnsupported)) {
    failures.push(`unsupported light report mismatch: ${JSON.stringify(observedUnsupported)} != ${JSON.stringify(expectedUnsupported)}`)
  }
  if ((lf.silentDowngrades ?? []).length !== 0) failures.push(`silent light downgrades: ${(lf.silentDowngrades ?? []).join(', ')}`)
  if ((lf.losses ?? []).length < expected.lights.losses.length) failures.push('omitted light/effect losses not reported')

  if (!Array.isArray(report.sampleErrors) || report.sampleErrors.length !== 0) {
    failures.push(`sample errors present: ${JSON.stringify(report.sampleErrors ?? null)}`)
  }
  if ((report.unsupportedCapabilities ?? []).length === 0) {
    failures.push('unsupported capabilities list empty despite omitted area lights / glow / fog')
  }

  checks.expectedRetimeFrames = expected.retimeFrames
  return { pass: failures.length === 0, failures, checks }
}

/**
 * Evaluate a clean + 4-second reimport pair, verifying both variants and the
 * exact retime offset on cut and event frames.
 */
export function evaluateCombinedProbe({ cleanReport, reimportReport, expectedClean, expectedReimport, retimeSeconds = UNITY_PROBE_PROFILE.retimeSeconds, fps = UNITY_PROBE_PROFILE.fps }) {
  const clean = evaluateUnityProbeReport(cleanReport, { ...expectedClean, variant: 'clean' })
  const reimport = evaluateUnityProbeReport(reimportReport, { ...expectedReimport, variant: 'reimport' })
  const failures = [
    ...clean.failures.map((f) => `clean: ${f}`),
    ...reimport.failures.map((f) => `reimport: ${f}`),
  ]
  const deltaFrames = retimeSeconds * fps
  const cleanTimes = (cleanReport?.markerDispatch?.sequence ?? []).map((d) => d.outputFrame)
  const reimportTimes = (reimportReport?.markerDispatch?.sequence ?? []).map((d) => d.outputFrame)
  if (cleanTimes.length !== reimportTimes.length || cleanTimes.some((f, i) => reimportTimes[i] - f !== deltaFrames)) {
    failures.push(`4s reimport marker retime offset mismatch (expected +${deltaFrames} frames)`)
  }
  const cleanCuts = (cleanReport?.cameraSelection?.controlClips ?? []).map((c) => c.startFrame)
  const reimportCuts = (reimportReport?.cameraSelection?.controlClips ?? []).map((c) => c.startFrame)
  if (cleanCuts.length !== reimportCuts.length || cleanCuts.some((f, i) => reimportCuts[i] - f !== deltaFrames)) {
    failures.push(`4s reimport cut retime offset mismatch (expected +${deltaFrames} frames)`)
  }
  return {
    pass: failures.length === 0,
    failures,
    clean,
    reimport,
    retime: { seconds: retimeSeconds, frames: deltaFrames, fps },
  }
}
