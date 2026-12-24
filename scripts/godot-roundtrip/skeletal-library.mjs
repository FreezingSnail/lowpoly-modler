/**
 * S0 diagnostic (lowpoly-modler-g833.6): qualify minimal glTF skeletal
 * library representations in Godot 4.7.2, isolated from shipping writer.
 * Pure + exporter logic here; Godot staging in skeletal-library-main.mjs.
 */
import * as THREE from 'three'
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js'

export const SKELETAL = Object.freeze({
  clipName: 'Bend',
  jointNames: ['arm', 'elbow'],
  elbowRestY: 1,
  tipRest: [0, 2, 0],
  // +90deg about Z at elbow: tip (0,2,0) -> (-1,1,0); rest tip (0,2,0)
  expectedTipAt1s: [-1, 1, 0],
  expectedRestTip: [0, 2, 0],
  duration: 1,
})

export const IMPORTER_PROFILE = Object.freeze({
  engine: 'recorded at runtime from --version; approval gated to 4.7.2 (see evaluateImportGate)',
  modelImport: 'Scene',
  libraryImport: 'Animation Library (importer="animation_library" sidecar)',
  animationImport: true,
  fps: 120,
  trimming: false,
  optimizerEnabled: false,
  removeImmutableTracks: true,
  importRestAsReset: false,
})

/** Analytic inverse binds for [arm, elbow] (column-major MAT4). */
export const EXPECTED_INVERSE_BINDS = Object.freeze([
  Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]),
  Object.freeze([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, -1, 0, 1]),
])

export const APPROVED_ENGINE_PREFIX = '4.7.2'

/** FileReader polyfill for GLTFExporter binary path under Node. Exporter only needs readAsArrayBuffer for GLB assembly. */
export class NodeFileReader {
  result = null
  onloadend = null
  readAsArrayBuffer(blob) {
    void blob.arrayBuffer().then((b) => { this.result = b; this.onloadend?.() })
  }
  readAsDataURL(blob) {
    void blob.arrayBuffer().then((b) => {
      this.result = `data:${blob.type || 'application/octet-stream'};base64,${Buffer.from(b).toString('base64')}`
      this.onloadend?.()
    })
  }
}
export function ensureFileReader() {
  if (globalThis.FileReader === undefined) globalThis.FileReader = NodeFileReader
}

function bendClip() {
  const q0 = new THREE.Quaternion()
  const q1 = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI / 2)
  const track = new THREE.QuaternionKeyframeTrack('elbow.quaternion', [0, 1], [...q0.toArray(), ...q1.toArray()])
  return new THREE.AnimationClip(SKELETAL.clipName, SKELETAL.duration, [track])
}

function buildJoints({ extraHierarchy = false, elbowY = 1 } = {}) {
  const arm = new THREE.Object3D(); arm.name = 'arm'; arm.position.set(0, 0, 0)
  const elbow = new THREE.Object3D(); elbow.name = 'elbow'; elbow.position.set(0, elbowY, 0)
  if (extraHierarchy) {
    const extra = new THREE.Object3D(); extra.name = 'extra'
    arm.add(extra); extra.add(elbow)
  } else arm.add(elbow)
  return { arm, elbow }
}

function buildSkinnedMesh(arm, elbow) {
  const geo = new THREE.BufferGeometry()
  geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([-0.1, 0, 0, 0.1, 0, 0, 0, 2, 0]), 3))
  geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3))
  geo.setAttribute('skinIndex', new THREE.BufferAttribute(new Uint16Array([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 0]), 4))
  geo.setAttribute('skinWeight', new THREE.BufferAttribute(new Float32Array([1, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0]), 4))
  const mat = new THREE.MeshBasicMaterial({ color: 0xffffff })
  const mesh = new THREE.SkinnedMesh(geo, mat)
  mesh.name = 'triangle'
  const invElbow = new THREE.Matrix4().makeTranslation(0, -1, 0)
  const skeleton = new THREE.Skeleton([arm, elbow], [new THREE.Matrix4(), invElbow])
  mesh.addBone?.(arm)
  mesh.bind(skeleton, new THREE.Matrix4())
  mesh.normalizeSkinWeights()
  return mesh
}

/**
 * Narrowly-scoped exporter plugin: after normal node/animation write,
 * append a mesh-free skin declaration (joints + inverse binds) for the
 * given joint objects. No dummy render mesh, no node.skin reference.
 * Mirrors GLTFExporter.processSkin math: inverseBind * bindMatrix(identity).
 */
export function meshFreeSkinPlugin(joints, inverseBinds) {
  return (writer) => ({
    afterParse() {
      const json = writer.json
      const jointIdx = joints.map((j) => writer.nodeMap.get(j))
      if (jointIdx.some((v) => v === undefined)) throw new Error(`mesh-free skin: joint not in nodeMap: ${jointIdx}`)
      const flat = new Float32Array(inverseBinds.flatMap((m) => m.elements))
      json.skins = [...(json.skins ?? []), {
        inverseBindMatrices: writer.processAccessor(new THREE.BufferAttribute(flat, 16)),
        joints: jointIdx,
        skeleton: jointIdx[0],
        name: 'skeletal-library-skin',
      }]
    },
  })
}

async function exportScene(scene, { clip = null, skinPlugin = null } = {}) {
  ensureFileReader()
  const exporter = new GLTFExporter()
  if (skinPlugin) exporter.register(skinPlugin)
  const opts = { binary: true, trs: true }
  if (clip) opts.animations = [clip]
  const out = await exporter.parseAsync(scene, opts)
  if (!(out instanceof ArrayBuffer)) throw new Error('GLTFExporter did not return ArrayBuffer')
  return new Uint8Array(out)
}

/** Build all payloads. Returns Map name->Uint8Array plus metadata. */
export async function buildPayloads() {
  const payloads = new Map()
  const inv = [new THREE.Matrix4(), new THREE.Matrix4().makeTranslation(0, -1, 0)]

  // A: nodes + channels only (no skin, no mesh)
  {
    const { arm } = buildJoints()
    const s = new THREE.Scene(); s.name = 'library-nodes-only'; s.add(arm)
    payloads.set('nodes-only', await exportScene(s, { clip: bendClip() }))
  }
  // B: nodes/channels + declared skin/inverse binds, no mesh (extension)
  {
    const { arm, elbow } = buildJoints()
    const s = new THREE.Scene(); s.name = 'library-skin-declared'; s.add(arm)
    payloads.set('skin-declared', await exportScene(s, { clip: bendClip(), skinPlugin: meshFreeSkinPlugin([arm, elbow], inv) }))
  }
  // B-stripped: B with skins[] removed (optimizer/postprocessor loss model)
  payloads.set('skin-stripped', stripSkinDeclaration(payloads.get('skin-declared')))
  // B-extra: extra identity hierarchy level between arm and elbow
  {
    const { arm, elbow } = buildJoints({ extraHierarchy: true })
    const s = new THREE.Scene(); s.name = 'library-extra-hierarchy'; s.add(arm)
    payloads.set('extra-hierarchy', await exportScene(s, { clip: bendClip(), skinPlugin: meshFreeSkinPlugin([arm, elbow], inv) }))
  }
  // B-pivot: nonzero pivot offset — elbow rest Y 1.5 instead of 1.0
  {
    const { arm, elbow } = buildJoints({ elbowY: 1.5 })
    const s = new THREE.Scene(); s.name = 'library-pivot-offset'; s.add(arm)
    payloads.set('pivot-offset', await exportScene(s, { clip: bendClip(), skinPlugin: meshFreeSkinPlugin([arm, elbow], inv) }))
  }
  // Base model: skinned triangle, no animation (imported as Scene)
  {
    const { arm, elbow } = buildJoints()
    const s = new THREE.Scene(); s.name = 'base'; s.add(arm); s.add(buildSkinnedMesh(arm, elbow))
    payloads.set('base', await exportScene(s))
  }
  // Bundled: skinned triangle + clip (reference, imported as Scene)
  {
    const { arm, elbow } = buildJoints()
    const s = new THREE.Scene(); s.name = 'bundled'; s.add(arm); s.add(buildSkinnedMesh(arm, elbow))
    payloads.set('bundled', await exportScene(s, { clip: bendClip() }))
  }
  return payloads
}

// --- GLB parse/rewrite (pure) ---

export function parseGlb(bytes) {
  const u = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)
  const v = new DataView(u.buffer, u.byteOffset, u.byteLength)
  if (u.byteLength < 20 || v.getUint32(0, true) !== 0x46546c67 || v.getUint32(4, true) !== 2) throw new Error('not GLB2')
  const jlen = v.getUint32(12, true)
  if (v.getUint32(16, true) !== 0x4e4f534a) throw new Error('GLB JSON chunk missing')
  const json = JSON.parse(new TextDecoder().decode(u.subarray(20, 20 + jlen)).replace(/\0+$/u, ''))
  const bo = 20 + jlen
  let bin = new Uint8Array(0)
  if (u.byteLength > bo + 8) {
    const blen = v.getUint32(bo, true)
    if (v.getUint32(bo + 4, true) === 0x004e4942) bin = u.subarray(bo + 8, bo + 8 + blen)
  }
  return { json, bin }
}

export function rebuildGlb(json, bin) {
  const jb = new TextEncoder().encode(JSON.stringify(json))
  const jpad = Math.ceil(jb.byteLength / 4) * 4
  const bpad = bin.byteLength ? Math.ceil(bin.byteLength / 4) * 4 : 0
  const out = new Uint8Array(12 + 8 + jpad + (bin.byteLength ? 8 + bpad : 0))
  const v = new DataView(out.buffer)
  v.setUint32(0, 0x46546c67, true); v.setUint32(4, 2, true); v.setUint32(8, out.byteLength, true)
  v.setUint32(12, jpad, true); v.setUint32(16, 0x4e4f534a, true)
  out.set(jb, 20); out.fill(0x20, 20 + jb.byteLength, 20 + jpad)
  if (bin.byteLength) {
    const h = 20 + jpad
    v.setUint32(h, bpad, true); v.setUint32(h + 4, 0x004e4942, true)
    out.set(bin, h + 8)
  }
  return out
}

/** Remove skins[] (and node.skin refs). Accessor orphaned intentionally: models an optimizer deleting the declaration. */
export function stripSkinDeclaration(bytes) {
  const { json, bin } = parseGlb(bytes)
  delete json.skins
  for (const n of json.nodes ?? []) delete n.skin
  return rebuildGlb(json, bin)
}

const COMP = { 5120: Int8Array, 5121: Uint8Array, 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array }
const NCOMP = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT4: 16 }

export function readAccessorFloats(json, bin, idx) {
  const acc = json.accessors?.[idx]
  if (!acc) throw new Error(`accessor ${idx} missing`)
  const bv = json.bufferViews?.[acc.bufferView]
  if (!bv) throw new Error(`bufferView missing for accessor ${idx}`)
  const Ctor = COMP[acc.componentType]
  const n = NCOMP[acc.type]
  const start = (bv.byteOffset ?? 0) + (acc.byteOffset ?? 0)
  const out = new Float64Array(acc.count * n)
  // honour stride if present
  const stride = bv.byteStride ?? Ctor.BYTES_PER_ELEMENT * n
  const view = new DataView(bin.buffer, bin.byteOffset + start, stride * acc.count)
  for (let i = 0; i < acc.count; i++) for (let c = 0; c < n; c++) {
    const o = i * stride + c * Ctor.BYTES_PER_ELEMENT
    out[i * n + c] = acc.componentType === 5126 ? view.getFloat32(o, true)
      : acc.componentType === 5125 ? view.getUint32(o, true)
      : acc.componentType === 5123 ? view.getUint16(o, true)
      : acc.componentType === 5121 ? view.getUint8(o) : view.getInt8(o)
  }
  return out
}

/** Canonical rig extracted from parsed GLB bytes. Parent from node children graph. */
export function canonicalRig(bytes) {
  const { json, bin } = parseGlb(bytes)
  const nodes = json.nodes ?? []
  const parent = new Map()
  nodes.forEach((n, i) => (n.children ?? []).forEach((c) => parent.set(c, i)))
  const skin = json.skins?.[0] ?? null
  let inverseBinds = null
  let inverseBindError = null
  let inverseBindAccessor = null
  if (skin) {
    const accIdx = skin.inverseBindMatrices
    const acc = json.accessors?.[accIdx] ?? null
    inverseBindAccessor = acc ? {
      index: accIdx, componentType: acc.componentType, type: acc.type, count: acc.count,
      bufferView: acc.bufferView ?? null,
      bufferViewByteOffset: json.bufferViews?.[acc.bufferView]?.byteOffset ?? 0,
      byteOffset: acc.byteOffset ?? 0,
    } : { index: accIdx ?? null, missing: true }
    try {
      const f = readAccessorFloats(json, bin, accIdx)
      inverseBinds = []
      for (let i = 0; i < skin.joints.length; i++) inverseBinds.push([...f.subarray(i * 16, i * 16 + 16)])
    } catch (e) { inverseBindError = String(e?.message ?? e) }
  }
  const channels = (json.animations ?? []).flatMap((a, ai) => (a.channels ?? []).map((c) => {
    const sampler = a.samplers?.[c.sampler] ?? null
    const accOf = (ix) => (json.accessors?.[ix] ? { index: ix, componentType: json.accessors[ix].componentType, type: json.accessors[ix].type, count: json.accessors[ix].count } : { index: ix ?? null, missing: true })
    return {
      animationIndex: ai, animationName: a.name ?? null,
      sampler: c.sampler ?? null,
      samplerInput: sampler ? accOf(sampler.input) : null,
      samplerOutput: sampler ? accOf(sampler.output) : null,
      node: c.target?.node ?? null,
      nodeResolved: Number.isInteger(c.target?.node) && c.target.node >= 0 && c.target.node < nodes.length,
      nodeName: nodes[c.target?.node]?.name ?? null, path: c.target?.path ?? null,
    }
  }))
  return {
    hasSkin: skin !== null,
    skin: skin ? {
      joints: (skin.joints ?? []).map((i) => nodes[i]?.name ?? `#${i}`), jointIndices: [...(skin.joints ?? [])],
      skeletonIndex: skin.skeleton ?? null, skeletonName: nodes[skin.skeleton]?.name ?? null,
      inverseBinds, inverseBindError, inverseBindAccessor,
    } : null,
    jointsInSkinOrder: skin ? [...(skin.joints ?? [])] : [],
    nodes: nodes.map((n, i) => ({
      index: i, name: n.name ?? null, parentName: parent.has(i) ? (nodes[parent.get(i)]?.name ?? null) : null,
      translation: n.translation ?? [0, 0, 0], mesh: n.mesh ?? null, skin: n.skin ?? null,
    })),
    channels,
    meshes: (json.meshes ?? []).length,
    animations: (json.animations ?? []).map((a) => a.name),
    accessors: (json.accessors ?? []).length,
  }
}

function matNear(a, b, tol = 1e-6) {
  return Array.isArray(a) && a.length === 16 && a.every((v, i) => Number.isFinite(v) && Math.abs(v - b[i]) <= tol)
}

export function canonicalCompare(baseRig, libRig) {
  const issues = []
  const byName = (rig, name) => rig.nodes.find((n) => n.name === name)
  for (const name of SKELETAL.jointNames) {
    const a = byName(baseRig, name); const b = byName(libRig, name)
    if (!b) { issues.push(`joint ${name} missing in library`); continue }
    if (a?.parentName !== b.parentName) issues.push(`joint ${name} parent mismatch: base=${a?.parentName} lib=${b.parentName}`)
    const dt = a?.translation.map((v, i) => Math.abs(v - b.translation[i]))
    if (dt?.some((d) => d > 1e-6)) issues.push(`joint ${name} rest translation mismatch: base=${a.translation} lib=${b.translation}`)
  }
  if (!libRig.hasSkin) issues.push('library has no skin declaration')
  else {
    const exp = SKELETAL.jointNames
    const baseJoints = baseRig.skin?.joints ?? exp
    if (JSON.stringify(libRig.skin.joints) !== JSON.stringify(baseJoints)) issues.push(`skin joint order mismatch: ${libRig.skin.joints} != base ${baseJoints}`)
    if (JSON.stringify(libRig.skin.joints) !== JSON.stringify(exp)) issues.push(`skin joint order mismatch vs expected: ${libRig.skin.joints} != ${exp}`)
    // skeleton target must be the first joint, by name and index semantics
    const baseSkeleton = baseRig.skin?.skeletonName ?? exp[0]
    if (libRig.skin.skeletonName !== baseSkeleton) issues.push(`skin skeleton mismatch: lib=${libRig.skin.skeletonName} (index ${libRig.skin.skeletonIndex}) base=${baseSkeleton}`)
    if (libRig.skin.skeletonName !== libRig.skin.joints[0]) issues.push(`skin skeleton is not first joint: skeleton=${libRig.skin.skeletonName} joints[0]=${libRig.skin.joints[0]}`)
    // inverse bind accessor + values (actual BIN bytes via canonicalRig)
    const ia = libRig.skin.inverseBindAccessor
    if (libRig.skin.inverseBindError) issues.push(`inverseBind accessor unreadable: ${libRig.skin.inverseBindError}`)
    else if (!ia || ia.missing) issues.push(`inverseBind accessor missing: ${ia?.index}`)
    else {
      if (ia.componentType !== 5126 || ia.type !== 'MAT4') issues.push(`inverseBind accessor type mismatch: componentType=${ia.componentType} type=${ia.type} (want 5126/MAT4)`)
      if (ia.count !== libRig.skin.joints.length) issues.push(`inverseBind accessor count mismatch: count=${ia.count} joints=${libRig.skin.joints.length}`)
    }
    if (libRig.skin.inverseBinds) {
      libRig.skin.joints.forEach((jn, i) => {
        const got = libRig.skin.inverseBinds[i]
        const expM = EXPECTED_INVERSE_BINDS[i]
        const baseM = baseRig.skin?.inverseBinds?.[i]
        if (expM && !matNear(got, expM)) issues.push(`inverseBind[${i}] (${jn}) mismatch vs expected: got=${got?.map((v) => +v.toFixed(6))} want=${[...expM]}`)
        if (baseM && !matNear(got, baseM)) issues.push(`inverseBind[${i}] (${jn}) mismatch vs base`)
      })
    }
  }
  // Animation channel semantics: Bend must rotate elbow; every channel must resolve.
  const chans = libRig.channels ?? []
  if (chans.length === 0) issues.push('library has no animation channels (want Bend rotation on elbow)')
  for (const c of chans) {
    const where = `channel[${c.animationName ?? c.animationIndex}]`
    if (!c.nodeResolved) issues.push(`${where} target unresolved: node=${c.node} nodeName=${c.nodeName}`)
    else if (!SKELETAL.jointNames.includes(c.nodeName)) issues.push(`${where} target not a joint: nodeName=${c.nodeName}`)
    if (!['translation', 'rotation', 'scale'].includes(c.path)) issues.push(`${where} target path invalid: ${c.path}`)
    if (c.samplerInput?.missing || c.samplerOutput?.missing) issues.push(`${where} sampler accessor missing: in=${c.samplerInput?.index} out=${c.samplerOutput?.index}`)
    else if (c.samplerInput && c.samplerOutput && c.samplerInput.count !== c.samplerOutput.count) issues.push(`${where} sampler accessor count mismatch: in=${c.samplerInput.count} out=${c.samplerOutput.count}`)
  }
  if (!chans.some((c) => c.nodeName === 'elbow' && c.path === 'rotation' && c.nodeResolved)) {
    issues.push(`no rotation channel on elbow: channels=${chans.map((c) => `${c.nodeName}:${c.path}`).join(',') || '(none)'}`)
  }
  return { pass: issues.length === 0, issues }
}

export function vecNear(a, b, tol = 1e-3) {
  return Array.isArray(a) && a.length === 3 && a.every((v, i) => Math.abs(v - b[i]) <= tol)
}

/** quaternion angle (deg) between identity and q=[x,y,z,w] */
export function quatAngleDeg(q) {
  if (!q) return null
  const w = Math.min(1, Math.abs(q[3] ?? 0))
  return (2 * Math.acos(w) * 180) / Math.PI
}

/**
 * Decide profile verdict from per-payload evidence.
 * evidence: { name: { canonicalPass, godot: {trackPath,resolved,rotationDeg,tip1s,...}, validatorErrors } }
 */
export function evaluatePayload(ev) {
  const failures = []
  if (!ev.canonicalPass) failures.push(...(ev.canonical?.issues ?? ['canonical fail']))
  const g = ev.godot
  if (!g) failures.push('godot unavailable')
  else {
    if (!String(g.trackPath ?? '').includes('Skeleton3D') || !String(g.trackPath).endsWith(':elbow')) failures.push(`track path not Skeleton3D:elbow: ${g.trackPath}`)
    if (!g.resolved) failures.push('track unresolved on base model')
    if (g.rotationDeg == null || Math.abs(g.rotationDeg - 90) > 0.2) failures.push(`elbow rotation@1s=${g.rotationDeg} (want 90)`)
    if (!vecNear(g.tip1s, SKELETAL.expectedTipAt1s, 2e-3)) failures.push(`tip@1s=${g.tip1s} (want ${SKELETAL.expectedTipAt1s})`)
    if (!vecNear(g.tip0s, SKELETAL.expectedRestTip, 2e-3)) failures.push(`rest tip=${g.tip0s} (want ${SKELETAL.expectedRestTip})`)
  }
  if (ev.validatorErrors > 0) failures.push(`validator errors=${ev.validatorErrors}`)
  return { pass: failures.length === 0, failures }
}

/**
 * Engine/importer gate. observed = { engineVersion, optimizerEnabled,
 *   libraries: { [file]: { importer, params } } } — params from the FINAL
 * post-rewrite .import sidecars (probe/main), importer from final sidecar.
 * Approved profile is applicable only to the recorded engine + profile.
 */
export function evaluateImportGate(observed) {
  const failures = []
  const checks = {}
  const engine = String(observed?.engineVersion ?? '')
  checks.engineVersion = engine || null
  checks.engineApproved = engine.startsWith(APPROVED_ENGINE_PREFIX) || engine.includes(` ${APPROVED_ENGINE_PREFIX}.`) || engine.includes(APPROVED_ENGINE_PREFIX)
  // stricter: first dotted version token must be 4.7.2
  const m = engine.match(/(\d+\.\d+\.\d+)/)
  checks.engineApproved = m !== null && m[1] === APPROVED_ENGINE_PREFIX
  if (!checks.engineApproved) failures.push(`unsupported engine "${engine || '(missing)'}" (approved profile only for ${APPROVED_ENGINE_PREFIX}; recorded from --version)`)
  checks.optimizerEnabled = observed?.optimizerEnabled ?? null
  if (observed?.optimizerEnabled !== false) failures.push(`AnimationPlayer optimizer not observed off: optimizerEnabled=${observed?.optimizerEnabled ?? '(missing)'}`)
  const libs = observed?.libraries ?? {}
  const files = Object.keys(libs)
  if (files.length === 0) failures.push('no observed library sidecars (post-rewrite importer evidence missing)')
  checks.libraries = {}
  for (const f of files) {
    const lib = libs[f] ?? {}
    const p = lib.params ?? {}
    const norm = (v) => String(v ?? '').replace(/^"|"$/gu, '')
    const c = {
      importer: lib.importer ?? null,
      importerIsAnimationLibrary: norm(lib.importer) === 'animation_library',
      fps: p['animation/fps'] ?? null,
      fpsIs120: Number(p['animation/fps']) === 120,
      import: p['animation/import'] ?? null,
      trimming: p['animation/trimming'] ?? null,
      removeImmutable: p['animation/remove_immutable_tracks'] ?? null,
      importRestAsReset: p['animation/import_rest_as_RESET'] ?? null,
    }
    checks.libraries[f] = c
    if (!c.importerIsAnimationLibrary) failures.push(`${f}: final importer is not animation_library: ${lib.importer ?? '(missing)'}`)
    if (!c.fpsIs120) failures.push(`${f}: animation/fps != 120: ${c.fps ?? '(missing)'}`)
    if (norm(c.import) !== 'true') failures.push(`${f}: animation/import != true: ${c.import ?? '(missing)'}`)
    if (norm(c.trimming) !== 'false') failures.push(`${f}: animation/trimming != false: ${c.trimming ?? '(missing)'}`)
    if (norm(c.removeImmutable) !== 'true') failures.push(`${f}: animation/remove_immutable_tracks != true: ${c.removeImmutable ?? '(missing)'}`)
    if (norm(c.importRestAsReset) !== 'false') failures.push(`${f}: animation/import_rest_as_RESET != false: ${c.importRestAsReset ?? '(missing)'}`)
  }
  // skin-declared library specifically must be present in observed evidence
  if (!Object.keys(libs).some((f) => f.includes('skin-declared'))) failures.push('skin-declared.glb missing from observed library sidecars')
  return { pass: failures.length === 0, failures, checks }
}

export function chooseProfile(results, observed = null) {
  // results: name -> {pass, failures}; observed: gate evidence (required for approval)
  const gate = evaluateImportGate(observed ?? {})
  if (results['skin-declared']?.pass && gate.pass) {
    return { profile: 'mesh-free-skin-declared-library', fallback: 'bundled', approved: true, gate,
      reason: `nodes+channels+declared skin/inverse-binds (no mesh) resolves to Skeleton3D:elbow, 90deg@1s, tip (-1,1,0) on recorded engine ${observed?.engineVersion} with observed importer profile (fps 120, trimming off, optimizer off, animation_library)` }
  }
  const reasons = []
  if (!results['skin-declared']?.pass) reasons.push(`skin-declared failed: ${results['skin-declared']?.failures?.join('; ') ?? 'not run'}`)
  if (!gate.pass) reasons.push(`engine/importer gate failed (approved profile not applicable): ${gate.failures.join('; ')}`)
  return { profile: 'unsupported', fallback: 'bundled', approved: false, gate, reason: reasons.join(' | ') }
}

export async function validateWithKhronos(bytes, validator = null) {
  const { validateBytes } = validator ?? (await import('gltf-validator'))
  const report = await validateBytes(new Uint8Array(bytes), { maxErrors: 0, maxWarnings: 1000 })
  const issues = report.issues ?? {}
  return {
    errors: (issues.numErrors ?? 0),
    warnings: (issues.numWarnings ?? 0),
    messages: (issues.messages ?? []).map((m) => `${m.code}: ${m.message}`),
  }
}
