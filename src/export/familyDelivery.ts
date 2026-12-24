/**
 * V2 mixed-family delivery planner (pure, injectable).
 *
 * One planner feeds the editor panel and the headless CLI
 * (`scripts/stage-model/mixed.ts`): given a declarative config it
 * assigns deterministic destinations, exports bytes through an
 * injected exporter, validates the FINAL bytes (GLB profile decode +
 * library/model binding), runs injected importer/GPU/engine probes,
 * and produces manifest/validation/receipt/report documents.
 *
 * `verified` is claimed only when every required check passes on the
 * same inputs: final-byte decode, library bindings, importer present,
 * GPU host supported (when probed) and engine play. Missing engine /
 * importer / GPU failure degrades to `unverified`/`unsupported`,
 * never pass. A corrupt artifact names itself in `failedArtifacts`
 * and blocks verification. Old rigid family (R7, receipt v1/v2) and
 * model-only modes are untouched; this is additive (manifest v3-ish
 * `mode:'mixed-family'`, receipt `mode:'mixed-family'`).
 */
import { describeGlbProfile } from './skeletalExport'

export type FamilyProfile = 'rigid' | 'skeletal'
export type FamilyArtifactRole = 'model' | 'animation-library' | 'module' | 'lod' | 'source'
export type CheckStatus = 'pass' | 'fail' | 'unavailable' | 'unsupported' | 'incomplete'
export type PackageStatus = 'verified' | 'unverified' | 'fail' | 'write-failed'

export interface FamilyClipMeta {
  clipId: string
  name: string
  runtimeName?: string | null
  fps: number
  endFrame: number
  durationSeconds: number
  seconds?: number
  loop: boolean | string
  rootBinding?: string | null
  displacement?: string
  markers?: { id: string; name: string; frame: number; seconds: number }[]
  eligible?: boolean
  ineligibilityReason?: string | null
}

export interface MixedModelSpec { id: string; profile: FamilyProfile; sourceId: string; mode?: 'model-only' | 'model-with-animations' }
export interface MixedLibrarySpec { id: string; profile: FamilyProfile; sourceId: string; clipIds?: string[] }
export interface MixedModuleSpec { id: string; kind: 'rigid' | 'weighted' | 'skeletal'; sourceId: string; slotId?: string | null; anchorBinding?: string | null; rootGroupId?: string | null; /** Hot-swap replacement candidate (engine probe only; not a package artifact). */ replacement?: { sourceId: string; rootGroupId?: string | null; kind?: 'rigid' | 'weighted' | 'skeletal' } | null }
export interface MixedLodSpec { id: string; sourceId: string; qualified: boolean; reason?: string }

export interface MixedFamilyConfig {
  familyId: string
  exporterVersion?: string
  models: MixedModelSpec[]
  libraries: MixedLibrarySpec[]
  modules?: MixedModuleSpec[]
  lod?: MixedLodSpec[]
  /** O1 opt-in only; never default. Refused for skeletal artifacts. */
  consolidateRigid?: boolean
  clips?: FamilyClipMeta[]
}

export interface PlannedArtifact {
  id: string
  role: FamilyArtifactRole
  profile: FamilyProfile | null
  kind: string | null
  sourceId: string
  destination: string
  consolidateRigid: boolean
  slotId?: string | null
  anchorBinding?: string | null
}
export interface PlanIssue { code: string; message: string; artifactId?: string; destination?: string }
export interface MixedFamilyPlan {
  familyId: string
  artifacts: PlannedArtifact[]
  sources: { sourceId: string; destination: string }[]
  excluded: { id: string; reason: string }[]
  issues: PlanIssue[]
  ok: boolean
}
export interface FamilyCheck { id: string; status: CheckStatus; required: boolean; message: string; artifact?: string }
export interface EngineProbeResult { status: 'pass' | 'fail' | 'unavailable'; engineVersion?: string | null; failures?: string[] }
export interface MixedFamilyDeps {
  exportArtifact: (a: PlannedArtifact) => Promise<Uint8Array>
  sourceBytes?: (sourceId: string) => Uint8Array
  hashBytes: (b: Uint8Array) => string
  validateArtifactBytes?: (a: PlannedArtifact, bytes: Uint8Array) => string[]
  verifyEngine?: (ctx: { artifacts: PlannedArtifact[] }) => Promise<EngineProbeResult>
  probeImporter?: () => 'available' | 'missing' | 'unknown'
  probeGpu?: () => 'supported' | 'unsupported' | 'unknown'
  /** Staged write; throw to simulate mid-write failure (rollback runs). */
  writeFile?: (destination: string, bytes: Uint8Array) => void | Promise<void>
  rollback?: () => void | Promise<void>
  host?: string
  nowMs?: () => number
  /** Known source ids (CLI: config `sources` keys); wired to planner stale-source. */
  knownSourceIds?: ReadonlySet<string>
}

/** Shared editor-panel ↔ CLI config builder (parity surface). */
export function mixedFamilyConfigFromDocument(args: {
  familyId: string
  profile: FamilyProfile
  clips: { id: string; name: string; endFrame: number; loop: boolean | string; markers?: { id: string; name: string; frame: number }[] }[]
  fps?: number
  consolidateRigid?: boolean
  includeLod?: boolean
}): MixedFamilyConfig {
  const fps = args.fps ?? 24
  return {
    familyId: args.familyId.trim() || 'mixed-family',
    models: [{ id: 'base', profile: args.profile, sourceId: 'base' }],
    libraries: args.clips.length ? [{ id: 'shared', profile: args.profile, sourceId: 'base' }] : [],
    modules: [],
    consolidateRigid: args.consolidateRigid === true,
    lod: args.includeLod ? [{ id: 'base-lod', sourceId: 'base', qualified: false, reason: 'LOD qualification not measured in editor; run CLI with qualified O2 output' }] : [],
    clips: args.clips.map((c) => ({
      clipId: c.id, name: c.name, runtimeName: c.name, fps,
      endFrame: c.endFrame, durationSeconds: c.endFrame / fps, seconds: c.endFrame / fps, loop: c.loop,
      markers: (c.markers ?? []).map((m) => ({ id: m.id, name: m.name, frame: m.frame, seconds: m.frame / fps })),
    })),
  }
}

const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
export function isSafeFamilyId(id: string): boolean { return SAFE_ID.test(id) && !id.includes('..') && !id.startsWith('.') }
export function isSafeDestination(p: string): boolean {
  return p.length > 0 && !p.startsWith('/') && !p.includes('\\') && !/^[A-Za-z]:/.test(p) &&
    p.split('/').every((s) => s !== '' && s !== '.' && s !== '..')
}
const byId = (a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id)

export function planMixedFamilyDelivery(config: MixedFamilyConfig, knownSourceIds?: ReadonlySet<string>): MixedFamilyPlan {
  const issues: PlanIssue[] = []
  const artifacts: PlannedArtifact[] = []
  const excluded: { id: string; reason: string }[] = []
  const dests = new Map<string, string>()
  const push = (a: PlannedArtifact) => {
    if (!isSafeFamilyId(a.id)) issues.push({ code: 'unsafe-id', message: `unsafe artifact id: ${a.id}`, artifactId: a.id })
    if (!isSafeDestination(a.destination)) issues.push({ code: 'unsafe-path', message: `unsafe destination: ${a.destination}`, artifactId: a.id, destination: a.destination })
    const prev = dests.get(a.destination)
    if (prev !== undefined) issues.push({ code: 'duplicate-destination', message: `duplicate destination ${a.destination} for ${prev} and ${a.id}`, artifactId: a.id, destination: a.destination })
    dests.set(a.destination, a.id)
    if (knownSourceIds !== undefined && !knownSourceIds.has(a.sourceId)) {
      issues.push({ code: 'stale-source', message: `source "${a.sourceId}" for artifact "${a.id}" is not in the known source set (stale path?)`, artifactId: a.id })
    }
    artifacts.push(a)
  }
  if (!isSafeFamilyId(config.familyId)) issues.push({ code: 'unsafe-id', message: `unsafe familyId: ${config.familyId}` })
  const consolidate = config.consolidateRigid === true
  for (const m of [...config.models].sort(byId)) {
    if (consolidate && m.profile === 'skeletal') issues.push({ code: 'consolidation-skeletal', message: `rigid consolidation requested for skeletal model "${m.id}": refused (would drop skins)`, artifactId: m.id })
    push({ id: m.id, role: 'model', profile: m.profile, kind: m.mode ?? 'model-only', sourceId: m.sourceId, destination: `models/${m.id}.glb`, consolidateRigid: consolidate && m.profile === 'rigid' })
  }
  for (const l of [...config.libraries].sort(byId)) {
    push({ id: l.id, role: 'animation-library', profile: l.profile, kind: 'animation-library', sourceId: l.sourceId, destination: `animations/${l.id}.glb`, consolidateRigid: false })
  }
  for (const m of [...(config.modules ?? [])].sort(byId)) {
    push({ id: m.id, role: 'module', profile: m.kind === 'rigid' ? 'rigid' : 'skeletal', kind: m.kind, sourceId: m.sourceId, destination: `modules/${m.id}.glb`, consolidateRigid: false, slotId: m.slotId ?? null, anchorBinding: m.anchorBinding ?? null })
  }
  for (const l of [...(config.lod ?? [])].sort(byId)) {
    if (l.qualified !== true) { excluded.push({ id: l.id, reason: l.reason ?? 'lod not qualified; excluded (O2 never alters V2 defaults)' }); continue }
    push({ id: l.id, role: 'lod', profile: 'rigid', kind: 'lod', sourceId: l.sourceId, destination: `lod/${l.id}.glb`, consolidateRigid: consolidate })
  }
  const sourceIds = [...new Set(artifacts.map((a) => a.sourceId))].sort()
  const sources = sourceIds.map((sourceId) => ({ sourceId, destination: `source/${sourceId}.lowpoly` }))
  for (const s of sources) {
    if (!isSafeFamilyId(s.sourceId)) issues.push({ code: 'unsafe-id', message: `unsafe source id: ${s.sourceId}` })
    if (dests.has(s.destination)) issues.push({ code: 'duplicate-destination', message: `duplicate destination ${s.destination}`, destination: s.destination })
    dests.set(s.destination, s.sourceId)
  }
  artifacts.sort((a, b) => a.destination.localeCompare(b.destination))
  return { familyId: config.familyId, artifacts, sources, excluded, issues, ok: issues.length === 0 }
}

export function defaultValidateArtifactBytes(a: PlannedArtifact, bytes: Uint8Array): string[] {
  const issues: string[] = []
  let desc: ReturnType<typeof describeGlbProfile>
  try { desc = describeGlbProfile(bytes) } catch (e) { return [`${a.destination}: undecodable GLB (${e instanceof Error ? e.message : 'decode failed'})`] }
  const expected = a.role === 'animation-library'
    ? (a.profile === 'skeletal' ? 'skeletal-library' : 'rigid-library')
    : (a.profile === 'skeletal' ? 'skeletal-model' : 'rigid-model')
  if (desc.profile !== expected) issues.push(`${a.destination}: decoded profile "${desc.profile}" != expected "${expected}"`)
  if (a.role === 'animation-library') {
    if (desc.animations.length === 0) issues.push(`${a.destination}: library carries no animations (stripped?)`)
    if (a.profile === 'skeletal' && desc.meshes > 0) issues.push(`${a.destination}: skeletal library carries geometry`)
  } else if (desc.meshes === 0) issues.push(`${a.destination}: model/module carries no meshes`)
  return issues
}

/** Decode a GLB's node names + library channel target names (final bytes). */
export function glbNodeAndTargetNames(bytes: Uint8Array): { nodes: string[]; targets: string[]; animations: string[] } {
  const d = describeGlbProfile(bytes)
  // targets need channel node indices: light re-parse of JSON chunk
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const jsonLen = view.getUint32(12, true)
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLen)).replace(/\0+$/u, '')) as any
  const targets = new Set<string>()
  for (const anim of json.animations ?? []) for (const ch of anim.channels ?? []) {
    const n = json.nodes?.[ch.target?.node]?.name
    if (typeof n === 'string') targets.add(n)
  }
  return { nodes: d.nodeNames.filter(Boolean), targets: [...targets].sort(), animations: d.animations }
}

export interface MixedFamilyResult {
  status: PackageStatus
  verified: boolean
  plan: MixedFamilyPlan
  manifest: Record<string, unknown> | null
  validation: Record<string, unknown>
  receipt: Record<string, unknown> | null
  /** Deterministic: hashed into receipt, byte-identical across double builds. */
  report: Record<string, unknown>
  /** Ephemeral timing/host evidence; NEVER inside hashed package bytes. */
  ephemeral: { elapsedMs: number; host: string }
  failedArtifacts: string[]
  error?: string
}

const jsonBytes = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v, null, 2)}\n`)

export async function buildMixedFamilyPackage(config: MixedFamilyConfig, deps: MixedFamilyDeps): Promise<MixedFamilyResult> {
  const t0 = deps.nowMs?.() ?? performance.now()
  const plan = planMixedFamilyDelivery(config, deps.knownSourceIds)
  const checks: FamilyCheck[] = []
  const failedArtifacts: string[] = []
  const finish = (status: PackageStatus, manifest: any, receipt: any, extra?: Partial<MixedFamilyResult>): MixedFamilyResult => {
    const verified = status === 'verified'
    const validation = {
      version: 1, mode: 'mixed-family', familyId: config.familyId, status,
      verified,
      checks: [...checks].sort((a, b) => a.id.localeCompare(b.id) || (a.artifact ?? '').localeCompare(b.artifact ?? '')),
      failedArtifacts: [...failedArtifacts].sort(),
      issues: plan.issues,
    }
    const elapsed = Math.round((deps.nowMs?.() ?? performance.now()) - t0)
    const eligibleClips = (config.clips ?? []).filter((c) => c.eligible !== false)
    const excludedClips = (config.clips ?? []).filter((c) => c.eligible === false)
    const report = {
      version: 1, familyId: config.familyId, status, verified,
      tested: [
        ...plan.artifacts.map((a) => `final-bytes:${a.destination}`),
        ...(deps.verifyEngine ? ['engine-play'] : []),
      ],
      excluded: [
        ...plan.excluded.map((e) => `lod:${e.id}:${e.reason}`),
        ...excludedClips.map((c) => `clip:${c.clipId}:${c.ineligibilityReason ?? 'ineligible'}`),
      ],
      limitations: [
        'browser editor cannot write multi-file directories; publish via CLI (see docs guide)',
        ...(deps.verifyEngine ? [] : ['engine verification not run (no verifier injected)']),
      ],
      fallbacks: ['bundled skeletal model (model-with-animations) when shared-library pairing is unverified', 'rigid family receipt-v1/v2 modes unchanged'],
      migration: ['rigid-only packages: keep using --family (receipt v2); mixed packages use mode mixed-family (receipt v3 shape, version:3)'],
      clips: eligibleClips,
    }
    return { status, verified, plan, manifest, validation, receipt, report, ephemeral: { elapsedMs: elapsed, host: deps.host ?? 'unknown-host' }, failedArtifacts: [...failedArtifacts].sort(), ...extra }
  }

  if (!plan.ok) {
    checks.push({ id: 'plan', status: 'fail', required: true, message: plan.issues.map((i) => i.message).join('; ') })
    for (const i of plan.issues) {
      if (i.destination) failedArtifacts.push(i.destination)
      else if (i.artifactId) { const a = plan.artifacts.find((x) => x.id === i.artifactId); if (a) failedArtifacts.push(a.destination) }
    }
    return finish('fail', null, null)
  }
  checks.push({ id: 'plan', status: 'pass', required: true, message: `${plan.artifacts.length} artifact(s), ${plan.sources.length} source(s), deterministic destinations` })

  const importer = deps.probeImporter?.() ?? 'unknown'
  checks.push(importer === 'available'
    ? { id: 'importer', status: 'pass', required: true, message: 'importer available' }
    : { id: 'importer', status: importer === 'missing' ? 'unavailable' : 'incomplete', required: true, message: importer === 'missing' ? 'importer missing; library profile unverified' : 'importer not probed' })
  const gpu = deps.probeGpu?.() ?? 'unknown'
  checks.push(gpu === 'unsupported'
    ? { id: 'gpu-host', status: 'unsupported', required: true, message: 'unsupported GPU host; engine verification cannot be claimed' }
    : { id: 'gpu-host', status: gpu === 'supported' ? 'pass' : 'incomplete', required: false, message: gpu === 'supported' ? 'GPU host supported' : 'GPU host not probed (engine pass, when present, is the stronger evidence)' })

  // Export + validate final bytes (before any write).
  const files: { destination: string; role: string; id: string; bytes: Uint8Array; sha256: string }[] = []
  const validate = deps.validateArtifactBytes ?? defaultValidateArtifactBytes
  try {
    for (const a of plan.artifacts) {
      const bytes = await deps.exportArtifact(a)
      const issues = validate(a, bytes)
      if (issues.length > 0) {
        failedArtifacts.push(a.destination)
        checks.push({ id: 'final-bytes', status: 'fail', required: true, artifact: a.destination, message: issues.join('; ') })
      } else {
        checks.push({ id: 'final-bytes', status: 'pass', required: true, artifact: a.destination, message: 'decoded GLB profile matches plan' })
      }
      files.push({ destination: a.destination, role: a.role, id: a.id, bytes, sha256: deps.hashBytes(bytes) })
    }
  } catch (e) {
    const msg = e instanceof Error ? e.message : 'export failed'
    checks.push({ id: 'export', status: 'fail', required: true, message: msg })
    return finish('fail', null, null, { error: msg })
  }
  if (failedArtifacts.length > 0) return finish('fail', null, null)

  // Library channel targets must resolve by node name in every model.
  const libFiles = files.filter((f) => f.role === 'animation-library')
  const modelFiles = files.filter((f) => f.role === 'model')
  for (const lib of libFiles) {
    const { targets } = glbNodeAndTargetNames(lib.bytes)
    for (const m of modelFiles) {
      const names = new Set(glbNodeAndTargetNames(m.bytes).nodes)
      const missing = targets.filter((t) => !names.has(t))
      if (missing.length > 0) {
        failedArtifacts.push(m.destination)
        checks.push({ id: 'library-bindings', status: 'fail', required: true, artifact: m.destination, message: `${m.destination} lacks library target node(s) ${missing.join(', ')} named by ${lib.destination}` })
      }
    }
  }
  // No-library (prop) package: binding check is N/A, non-required — must not block verified.
  if (!failedArtifacts.length) checks.push(libFiles.length
    ? { id: 'library-bindings', status: 'pass', required: true, message: 'all library targets resolve in every model' }
    : { id: 'library-bindings', status: 'pass', required: false, message: 'n/a: no library in package' })
  if (failedArtifacts.length > 0) return finish('fail', null, null)

  // Engine play (clean fixture in CLI; injected in tests).
  let engine: EngineProbeResult = { status: 'unavailable', failures: ['engine verifier not injected'] }
  if (deps.verifyEngine && importer !== 'missing' && gpu !== 'unsupported') engine = await deps.verifyEngine({ artifacts: plan.artifacts })
  checks.push({ id: 'engine-play', status: engine.status === 'pass' ? 'pass' : engine.status === 'fail' ? 'fail' : 'unavailable', required: true, message: engine.status === 'pass' ? `engine pass (${engine.engineVersion ?? 'unknown version'})` : (engine.failures?.[0] ?? `engine ${engine.status}`) })
  if (engine.status === 'fail') return finish('fail', null, null)

  const manifest: any = {
    version: 1, mode: 'mixed-family', familyId: config.familyId,
    exporterVersion: config.exporterVersion ?? 'unknown',
    consolidateRigid: config.consolidateRigid === true,
    clips: config.clips ?? [],
    artifacts: files.map((f) => ({ path: f.destination, role: f.role, id: f.id, sha256: f.sha256, byteLength: f.bytes.byteLength })).sort((a, b) => a.path.localeCompare(b.path)),
    sources: plan.sources,
    excluded: plan.excluded,
  }
  const allFiles = [...files]
  if (deps.sourceBytes) {
    for (const s of plan.sources) {
      const b = deps.sourceBytes(s.sourceId)
      allFiles.push({ destination: s.destination, role: 'source', id: s.sourceId, bytes: b, sha256: deps.hashBytes(b) })
    }
  }
  const canVerify = checks.filter((c) => c.required).every((c) => c.status === 'pass')
  // manifest/validation/receipt are themselves files; receipt hashes all but itself.
  const validationFiles = () => allFiles.map((f) => ({ path: f.destination, role: f.role, id: f.id, sha256: f.sha256, byteLength: f.bytes.byteLength })).sort((a, b) => a.path.localeCompare(b.path))
  manifest.artifacts = validationFiles()
  const preliminary = finish(canVerify ? 'verified' : 'unverified', manifest, null)
  manifest.validationStatus = preliminary.validation.status
  const validationDoc = preliminary.validation
  const receipt: any = { version: 3, mode: 'mixed-family', familyId: config.familyId, exporterVersion: manifest.exporterVersion, status: preliminary.status, verified: preliminary.verified, files: [...validationFiles(), { path: 'manifest.json', role: 'manifest', id: 'manifest', sha256: deps.hashBytes(jsonBytes(manifest)), byteLength: jsonBytes(manifest).byteLength }, { path: 'validation.json', role: 'validation', id: 'validation', sha256: deps.hashBytes(jsonBytes(validationDoc)), byteLength: jsonBytes(validationDoc).byteLength }, { path: 'report.json', role: 'report', id: 'report', sha256: deps.hashBytes(jsonBytes(preliminary.report)), byteLength: jsonBytes(preliminary.report).byteLength }].sort((a, b) => a.path.localeCompare(b.path)) }

  if (deps.writeFile) {
    try {
      const ordered = [...allFiles].sort((a, b) => a.destination.localeCompare(b.destination))
      for (const f of ordered) await deps.writeFile(f.destination, f.bytes)
      await deps.writeFile('manifest.json', jsonBytes(manifest))
      await deps.writeFile('validation.json', jsonBytes(validationDoc))
      await deps.writeFile('report.json', jsonBytes(preliminary.report))
      await deps.writeFile('receipt.json', jsonBytes(receipt))
    } catch (e) {
      await deps.rollback?.()
      checks.push({ id: 'write', status: 'fail', required: true, message: `mid-write failure: ${e instanceof Error ? e.message : 'write failed'} (rolled back)` })
      const r = finish('write-failed', manifest, receipt, { error: e instanceof Error ? e.message : 'write failed' })
      return r
    }
  }
  return finish(canVerify ? 'verified' : 'unverified', manifest, receipt)
}

const SHA256_K = [0x428a2f98,0x71374491,0xb5c0fbcf,0xe9b5dba5,0x3956c25b,0x59f111f1,0x923f82a4,0xab1c5ed5,0xd807aa98,0x12835b01,0x243185be,0x550c7dc3,0x72be5d74,0x80deb1fe,0x9bdc06a7,0xc19bf174,0xe49b69c1,0xefbe4786,0x0fc19dc6,0x240ca1cc,0x2de92c6f,0x4a7484aa,0x5cb0a9dc,0x76f988da,0x983e5152,0xa831c66d,0xb00327c8,0xbf597fc7,0xc6e00bf3,0xd5a79147,0x06ca6351,0x14292967,0x27b70a85,0x2e1b2138,0x4d2c6dfc,0x53380d13,0x650a7354,0x766a0abb,0x81c2c92e,0x92722c85,0xa2bfe8a1,0xa81a664b,0xc24b8b70,0xc76c51a3,0xd192e819,0xd6990624,0xf40e3585,0x106aa070,0x19a4c116,0x1e376c08,0x2748774c,0x34b0bcb5,0x391c0cb3,0x4ed8aa4a,0x5b9cca4f,0x682e6ff3,0x748f82ee,0x78a5636f,0x84c87814,0x8cc70208,0x90befffa,0xa4506ceb,0xbef9a3f7,0xc67178f2]
/** Sync pure-TS SHA-256 (browser+node parity; no node:crypto import in shared planner). */
export function sha256HexSync(bytes: Uint8Array): string {
  const H = [0x6a09e667,0xbb67ae85,0x3c6ef372,0xa54ff53a,0x510e527f,0x9b05688c,0x1f83d9ab,0x5be0cd19]
  const ro = (x: number, n: number) => (x >>> n) | (x << (32 - n))
  const bitLen = bytes.byteLength * 8
  const padded = new Uint8Array(Math.ceil((bytes.byteLength + 9) / 64) * 64)
  padded.set(bytes); padded[bytes.byteLength] = 0x80
  const dv = new DataView(padded.buffer)
  dv.setUint32(padded.byteLength - 4, bitLen >>> 0, false); dv.setUint32(padded.byteLength - 8, Math.floor(bitLen / 4294967296), false)
  const w = new Uint32Array(64)
  for (let off = 0; off < padded.length; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4, false)
    for (let i = 16; i < 64; i++) { const s0 = ro(w[i-15],7) ^ ro(w[i-15],18) ^ (w[i-15] >>> 3); const s1 = ro(w[i-2],17) ^ ro(w[i-2],19) ^ (w[i-2] >>> 10); w[i] = (w[i-16] + s0 + w[i-7] + s1) | 0 }
    let [a,b,c,d,e,f,g,h] = H
    for (let i = 0; i < 64; i++) {
      const S1 = ro(e,6) ^ ro(e,11) ^ ro(e,25); const ch = (e & f) ^ (~e & g)
      const t1 = (h + S1 + ch + SHA256_K[i] + w[i]) | 0; const S0 = ro(a,2) ^ ro(a,13) ^ ro(a,22); const maj = (a & b) ^ (a & c) ^ (b & c)
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + S0 + maj) | 0
    }
    H[0]=(H[0]+a)|0; H[1]=(H[1]+b)|0; H[2]=(H[2]+c)|0; H[3]=(H[3]+d)|0; H[4]=(H[4]+e)|0; H[5]=(H[5]+f)|0; H[6]=(H[6]+g)|0; H[7]=(H[7]+h)|0
  }
  return H.map((x) => (x >>> 0).toString(16).padStart(8, '0')).join('')
}

/**
 * Full recompute of a published mixed package: sha256 + byteLength for every
 * receipt entry (same-length corruption detected), stable/sorted/unique safe
 * paths, exact file count (receipt.json itself excepted), manifest cross-check,
 * and final-byte GLB decode for every .glb. Failures name the artifact.
 */
export function verifyMixedFamilyFiles(files: ReadonlyMap<string, Uint8Array>, receipt: any, hashBytes: (b: Uint8Array) => string = sha256HexSync): { ok: boolean; failures: string[] } {
  const failures: string[] = []
  if (receipt?.mode !== 'mixed-family') failures.push('receipt is not mixed-family')
  const entries: any[] = Array.isArray(receipt?.files) ? receipt.files : []
  if (!Array.isArray(receipt?.files)) failures.push('receipt.files missing')
  const paths = entries.map((f) => f?.path)
  if (paths.some((p, i) => paths.indexOf(p) !== i)) failures.push(children_dup(paths))
  if ([...paths].sort().join('\n') !== paths.join('\n')) failures.push('receipt.files not in stable sorted order')
  const receiptPaths = new Set<string>()
  for (const f of entries) {
    if (!isSafeDestination(f.path)) { failures.push(`unsafe path in receipt: ${f.path}`); continue }
    receiptPaths.add(f.path)
    const b = files.get(f.path)
    if (b === undefined) { failures.push(`missing artifact: ${f.path}`); continue }
    if (b.byteLength !== f.byteLength) failures.push(`byteLength mismatch: ${f.path} (receipt ${f.byteLength}, actual ${b.byteLength})`)
    const actual = hashBytes(b)
    if (f.sha256 && actual !== f.sha256) failures.push(`sha256 mismatch: ${f.path} (receipt ${f.sha256}, actual ${actual})`)
    if (typeof f.path === 'string' && f.path.endsWith('.glb')) {
      try { describeGlbProfile(b) } catch (e) { failures.push(`corrupt GLB final bytes: ${f.path} (${e instanceof Error ? e.message : 'decode failed'})`) }
    }
  }
  for (const p of files.keys()) {
    if (p === 'receipt.json') continue
    if (!receiptPaths.has(p)) failures.push(`unexpected file not in receipt: ${p}`)
  }
  // Manifest cross-check (final bytes): every manifest artifact hash must match receipt.
  const manBytes = files.get('manifest.json')
  if (manBytes !== undefined) {
    try {
      const man = JSON.parse(new TextDecoder().decode(manBytes)) as any
      const byPath = new Map(entries.map((f) => [f.path, f]))
      for (const a of man.artifacts ?? []) {
        const r = byPath.get(a.path)
        if (!r) failures.push(`manifest artifact missing from receipt: ${a.path}`)
        else if (r.sha256 !== a.sha256 || r.byteLength !== a.byteLength) failures.push(`manifest/receipt mismatch: ${a.path}`)
      }
    } catch { failures.push('manifest.json: undecodable JSON (corrupt artifact)') }
  }
  return { ok: failures.length === 0, failures }
}
function children_dup(paths: unknown[]): string { const seen = new Set(); const dups = paths.filter((p) => seen.has(p) ? true : (seen.add(p), false)); return `duplicate path in receipt: ${[...new Set(dups)].join(', ')}` }
export { jsonBytes as familyJsonBytes }
