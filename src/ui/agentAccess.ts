/**
 * Pure model for the desktop project-access panel.
 *
 * The Rust scene core owns attachments and grants. This controller
 * only mirrors the current `desktopSceneClient` snapshot, reads the packaged
 * MCP command, and forwards Disconnect. It never dispatches
 * scene requests itself.
 */

import type {
  DesktopSceneClient,
  DesktopSceneClientState,
} from '../scripting/desktopSceneClient'
import type {
  AcpCapabilityError,
  AcpCapabilityRole,
  AcpCapabilitySummary,
  AcpWriterOwnership,
} from '../scripting/desktopAcpClient'

/** Stable OpenCode server key used by the copyable setup. */
export const OPEN_CODE_SERVER_NAME = 'lowpoly_modler'

export type McpCatalogProfile = 'full' | 'compact'

/** Verified catalog identity surfaced for one external startup example. */
export interface McpCatalogIdentity {
  catalogProfile: McpCatalogProfile
  baseToolCount: number
  catalogFingerprint: string
  profileArgs: string[]
}

export interface McpSetupCapabilities extends AcpCapabilitySummary {
  catalogFingerprint?: string
  catalogIdentities?: McpCatalogIdentity[]
}

export type McpRoleCapability = AcpCapabilityRole
export type McpCapabilityError = AcpCapabilityError
export type McpWriterOwnership = AcpWriterOwnership

const SPECIALIST_ROLES = [
  'director',
  'blockout',
  'geometry',
  'surface',
  'animation',
  'cinematographer',
  'sequence-director',
  'reviewer',
] as const

const FULL_TOOL_NAMES = [
  'inspect_scene',
  'apply_edits',
  'render_scene',
  'export_scene',
  'save_project',
  'snapshot_project',
  'new_project',
  'open_project',
  'import_model',
  'insert_component',
  'bake_surface_normals',
  'assign_normal_map',
  'camera_view',
  'get_modeling_reference',
] as const

const COMPACT_TOOL_NAMES = [
  ...FULL_TOOL_NAMES,
  'create_part',
  'repeat',
  'assemble',
  'style_parts',
  'build_assembly',
  'render_preview',
  'inspect_object',
  'review_model',
] as const

const SPECIALIST_TOOL_NAMES = [
  'specialist_brief',
  'specialist_handoff',
  'specialist_resume',
  'specialist_review',
] as const

/** Explicit argv accepted by the helper for each catalog profile. */
export const COMPACT_PROFILE_ARGS = ['--profile', 'compact'] as const
export const FULL_PROFILE_ARGS = ['--profile', 'full'] as const
const FULL_CATALOG_FINGERPRINT = '44f19699770a534b'
const COMPACT_CATALOG_FINGERPRINT = '30761b40cba9da40'

/** Static expected identities mirroring modler-mcp embedded catalog profiles. */
export function catalogIdentities(): McpCatalogIdentity[] {
  return [
    {
      catalogProfile: 'full',
      baseToolCount: FULL_TOOL_NAMES.length,
      catalogFingerprint: FULL_CATALOG_FINGERPRINT,
      profileArgs: [...FULL_PROFILE_ARGS],
    },
    {
      catalogProfile: 'compact',
      baseToolCount: COMPACT_TOOL_NAMES.length,
      catalogFingerprint: COMPACT_CATALOG_FINGERPRINT,
      profileArgs: [...COMPACT_PROFILE_ARGS],
    },
  ]
}

export function catalogIdentityFor(
  profile: McpCatalogProfile,
  identities: McpCatalogIdentity[] = catalogIdentities(),
): McpCatalogIdentity {
  const match = identities.find((row) => row.catalogProfile === profile)
  if (match !== undefined && match.catalogFingerprint.length > 0) {
    return { ...match, profileArgs: [...match.profileArgs] }
  }
  const fallback = catalogIdentities().find((row) => row.catalogProfile === profile)
  if (fallback === undefined) {
    throw new Error(`unknown catalog profile: ${profile}`)
  }
  return fallback
}

/** Infer the catalog profile the way the helper parses argv (last valid wins). */
export function profileFromArgs(args: readonly string[]): McpCatalogProfile {
  let profile: McpCatalogProfile = 'compact'
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--profile') {
      const value = args[index + 1]
      if (value === 'compact' || value === 'full') {
        profile = value
      }
      index += 1
      continue
    }
    if (arg.startsWith('--profile=')) {
      const value = arg.slice('--profile='.length)
      if (value === 'compact' || value === 'full') {
        profile = value
      }
      continue
    }
    if (arg === '--specialist-config') {
      index += 1
    }
  }
  return profile
}

/**
 * Return argv selecting the named catalog for the external example. Existing
 * specialist flags and their values are preserved alongside the selected profile.
 */
export function argsForProfile(
  existing: readonly string[],
  profile: McpCatalogProfile,
): string[] {
  const preserved: string[] = []
  for (let index = 0; index < existing.length; index += 1) {
    const arg = existing[index]
    if (arg === '--profile') {
      index += 1
      continue
    }
    if (arg.startsWith('--profile=')) {
      continue
    }
    preserved.push(arg)
    if (arg === '--specialist-config' && index + 1 < existing.length) {
      preserved.push(existing[index + 1])
      index += 1
    }
  }
  if (profile === 'compact') {
    preserved.push(...COMPACT_PROFILE_ARGS)
  } else {
    preserved.push(...FULL_PROFILE_ARGS)
  }
  return preserved
}

export function commandForProfile(
  command: McpSetupReady,
  profile: McpCatalogProfile,
): McpSetupReady {
  return { ...command, args: argsForProfile(command.args, profile) }
}

export function setupForProfile(
  command: McpSetupCommand,
  profile: McpCatalogProfile,
): McpSetupCommand {
  return command.status === 'ready' ? commandForProfile(command, profile) : command
}

/** Static role matrix mirroring modler-mcp `specialist::role_capabilities`. */
export const SPECIALIST_ROLE_MATRIX: McpRoleCapability[] = [
  {
    role: 'director',
    readOnly: false,
    authoring: false,
    exportAuthorized: true,
    allowedTools: [
      'inspect_scene',
      'render_scene',
      'export_scene',
      'save_project',
      'snapshot_project',
      'get_modeling_reference',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 0,
    authoringPaths: [
      'inspect',
      'render',
      'review',
      'export-authorized',
      'save',
      'snapshot',
    ],
    roleGuidance:
      'Director: inspect, render and review to coordinate; export only with trusted host authorization; no authoring commands.',
  },
  {
    role: 'blockout',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'apply_edits',
      'render_scene',
      'snapshot_project',
      'get_modeling_reference',
      'create_part',
      'repeat',
      'assemble',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 33,
    authoringPaths: ['primitives', 'groups', 'placement', 'repeats', 'inspect', 'render'],
    roleGuidance:
      'Blockout: neutral primitives, grouping, placement, repeats and renders; no paint, material, deformation or animation.',
  },
  {
    role: 'geometry',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'apply_edits',
      'render_scene',
      'snapshot_project',
      'get_modeling_reference',
      'create_part',
      'repeat',
      'assemble',
      'build_assembly',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 75,
    authoringPaths: [
      'forms',
      'groups',
      'creation-profiles',
      'geometry-edit',
      'inspect',
      'render',
    ],
    roleGuidance:
      'Geometry: develop forms with loft, sweep, taper, bevel, smoothing, assembly and procedural detail; preserve silhouette and attachments; check weld-preview first; no paint or animation.',
  },
  {
    role: 'surface',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'apply_edits',
      'render_scene',
      'snapshot_project',
      'bake_surface_normals',
      'assign_normal_map',
      'get_modeling_reference',
      'style_parts',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 30,
    authoringPaths: ['paint', 'materials', 'uv', 'normal-bake', 'relief', 'inspect', 'render'],
    roleGuidance:
      'Surface: paint, materials, UV, normal bake and relief work without reshaping geometry or deleting parts.',
  },
  {
    role: 'animation',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'apply_edits',
      'render_scene',
      'snapshot_project',
      'get_modeling_reference',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 14,
    authoringPaths: ['clips', 'keys', 'motion-bakes', 'shared-rigs', 'inspect', 'render'],
    roleGuidance:
      'Animation: inspect pivots before keying; author clips, keys, motion bakes and shared rigs; close loops; review sampled poses for obstructions; preserve geometry and paint; request structural edits through geometry.',
  },
  {
    role: 'cinematographer',
    readOnly: false,
    authoring: true,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'apply_edits',
      'render_scene',
      'snapshot_project',
      'get_modeling_reference',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 7,
    authoringPaths: [
      'cameras',
      'camera-keys',
      'bindings',
      'shot-planning',
      'inspect',
      'render',
    ],
    roleGuidance:
      'Cinematographer: edit saved cameras, bindings and camera keys on existing clips; read subjects and preview shots; no model keys, geometry, materials, lighting, save, export or files.',
  },
  {
    role: 'sequence-director',
    readOnly: true,
    authoring: false,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'render_scene',
      'snapshot_project',
      'get_modeling_reference',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 0,
    authoringPaths: ['inspect', 'render', 'review', 'sequence-planning'],
    roleGuidance:
      'Sequence-director: planning and review only; inspect, render and review to coordinate narrative timing; no raw edit batches, authoring commands, save, export or file operations.',
  },
  {
    role: 'reviewer',
    readOnly: true,
    authoring: false,
    exportAuthorized: false,
    allowedTools: [
      'inspect_scene',
      'render_scene',
      'snapshot_project',
      'get_modeling_reference',
      'render_preview',
      'inspect_object',
      'review_model',
    ],
    allowedCommandCount: 0,
    authoringPaths: ['inspect', 'render', 'review'],
    roleGuidance:
      'Reviewer: read-only inspection, render and review tools only; no authoring, save, import or export.',
  },
]

function roleRow(role: string): McpRoleCapability | null {
  return SPECIALIST_ROLE_MATRIX.find((entry) => entry.role === role) ?? null
}

function baseTools(profile: 'full' | 'compact'): string[] {
  return [...(profile === 'compact' ? COMPACT_TOOL_NAMES : FULL_TOOL_NAMES)]
}

function specialistTools(): string[] {
  return [...SPECIALIST_TOOL_NAMES]
}

function allRoleNames(): string[] {
  return [...SPECIALIST_ROLES]
}

/** Standard unconfigured default matching the Rust setup capability summary. */
export function standardCapabilities(
  profile: 'full' | 'compact' = 'compact',
): McpSetupCapabilities {
  return {
    catalogProfile: profile,
    baseToolCount: baseTools(profile).length,
    catalogFingerprint: catalogIdentityFor(profile).catalogFingerprint,
    catalogIdentities: catalogIdentities(),
    advertisedTools: baseTools(profile),
    specialistTools: [],
    mode: 'standard',
    configuration: 'unconfigured',
    roleConfigured: false,
    readOnly: false,
    enforcement: 'none',
    reviewAvailable: false,
    writerOwnership: 'single-native-grant',
    requiresHostOrchestration: false,
    singleSessionLaunchable: true,
    absentRoles: allRoleNames(),
    capabilityMatrix: SPECIALIST_ROLE_MATRIX,
  }
}

export function guidedCapabilities(
  profile: 'full' | 'compact' = 'compact',
): McpSetupCapabilities {
  return {
    catalogProfile: profile,
    baseToolCount: baseTools(profile).length,
    catalogFingerprint: catalogIdentityFor(profile).catalogFingerprint,
    catalogIdentities: catalogIdentities(),
    advertisedTools: [...baseTools(profile), ...specialistTools()],
    specialistTools: specialistTools(),
    mode: 'staged-single-context',
    configuration: 'configured',
    roleConfigured: false,
    readOnly: false,
    enforcement: 'guidance-only',
    reviewAvailable: true,
    writerOwnership: 'single-native-grant',
    requiresHostOrchestration: false,
    singleSessionLaunchable: true,
    absentRoles: allRoleNames(),
    capabilityMatrix: SPECIALIST_ROLE_MATRIX,
  }
}

export function roleFilteredCapabilities(
  profile: 'full' | 'compact',
  role: string,
): McpSetupCapabilities {
  const row = roleRow(role)
  const base =
    profile === 'compact' && row !== null
      ? baseTools(profile).filter((name) => row.allowedTools.includes(name))
      : baseTools(profile)
  const writerOwnership: McpWriterOwnership =
    row === null || !row.authoring ? 'no-authoring-writer' : 'one-delegated-writer'
  return {
    catalogProfile: profile,
    baseToolCount: baseTools(profile).length,
    catalogFingerprint: catalogIdentityFor(profile).catalogFingerprint,
    catalogIdentities: catalogIdentities(),
    advertisedTools: [...base, ...specialistTools()],
    specialistTools: specialistTools(),
    mode: 'role-filtered',
    configuration: 'configured',
    role,
    roleConfigured: true,
    readOnly: row?.readOnly ?? false,
    enforcement: 'role-enforced',
    reviewAvailable: true,
    writerOwnership,
    requiresHostOrchestration: false,
    singleSessionLaunchable: true,
    absentRoles: allRoleNames().filter((candidate) => candidate !== role),
    capabilityMatrix: SPECIALIST_ROLE_MATRIX,
  }
}

export function isolatedCapabilities(
  profile: 'full' | 'compact' = 'compact',
): McpSetupCapabilities {
  return {
    catalogProfile: profile,
    baseToolCount: baseTools(profile).length,
    catalogFingerprint: catalogIdentityFor(profile).catalogFingerprint,
    catalogIdentities: catalogIdentities(),
    advertisedTools: [],
    specialistTools: specialistTools(),
    mode: 'isolated-specialists',
    configuration: 'configured',
    roleConfigured: false,
    readOnly: false,
    enforcement: 'host-orchestrated',
    reviewAvailable: true,
    writerOwnership: 'host-coordinated-one-writer',
    requiresHostOrchestration: true,
    singleSessionLaunchable: false,
    absentRoles: [],
    capabilityMatrix: SPECIALIST_ROLE_MATRIX,
  }
}

export function invalidCapabilities(
  profile: 'full' | 'compact',
  code: string,
  message: string,
): McpSetupCapabilities {
  return {
    catalogProfile: profile,
    baseToolCount: baseTools(profile).length,
    catalogFingerprint: catalogIdentityFor(profile).catalogFingerprint,
    catalogIdentities: catalogIdentities(),
    advertisedTools: [],
    specialistTools: [],
    mode: 'standard',
    configuration: 'invalid',
    roleConfigured: false,
    readOnly: false,
    enforcement: 'none',
    reviewAvailable: false,
    writerOwnership: 'single-native-grant',
    requiresHostOrchestration: false,
    singleSessionLaunchable: false,
    absentRoles: allRoleNames(),
    configError: { code, message },
    capabilityMatrix: SPECIALIST_ROLE_MATRIX,
  }
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    return null
  }
  return value as string[]
}

function normalizeCatalogIdentities(value: unknown): McpCatalogIdentity[] | null {
  if (!Array.isArray(value)) {
    return null
  }
  const rows: McpCatalogIdentity[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (
      (record.catalogProfile !== 'full' && record.catalogProfile !== 'compact') ||
      typeof record.baseToolCount !== 'number' ||
      typeof record.catalogFingerprint !== 'string' ||
      record.catalogFingerprint.length === 0
    ) {
      return null
    }
    const profileArgs = stringArray(record.profileArgs)
    if (profileArgs === null) {
      return null
    }
    rows.push({
      catalogProfile: record.catalogProfile,
      baseToolCount: record.baseToolCount,
      catalogFingerprint: record.catalogFingerprint,
      profileArgs,
    })
  }
  return rows.length > 0 ? rows : null
}

function normalizeRoleMatrix(value: unknown): McpRoleCapability[] | null {
  if (!Array.isArray(value)) {
    return null
  }
  const rows: McpRoleCapability[] = []
  for (const item of value) {
    const record = asRecord(item)
    if (
      typeof record.role !== 'string' ||
      typeof record.readOnly !== 'boolean' ||
      typeof record.authoring !== 'boolean' ||
      typeof record.exportAuthorized !== 'boolean' ||
      typeof record.allowedCommandCount !== 'number' ||
      typeof record.roleGuidance !== 'string'
    ) {
      return null
    }
    const allowedTools = stringArray(record.allowedTools)
    const authoringPaths = stringArray(record.authoringPaths)
    if (allowedTools === null || authoringPaths === null) {
      return null
    }
    rows.push({
      role: record.role,
      readOnly: record.readOnly,
      authoring: record.authoring,
      exportAuthorized: record.exportAuthorized,
      allowedTools,
      allowedCommandCount: record.allowedCommandCount,
      authoringPaths,
      roleGuidance: record.roleGuidance,
    })
  }
  return rows
}

/**
 * Accept only the bounded capability summary shape; invalid shapes fall back
 * to the documented unconfigured default for the selected catalog profile.
 */
export function normalizeCapabilities(
  value: unknown,
  fallbackProfile: 'full' | 'compact' = 'compact',
): McpSetupCapabilities {
  const record = asRecord(value)
  const profile =
    record.catalogProfile === 'full' || record.catalogProfile === 'compact'
      ? record.catalogProfile
      : fallbackProfile
  const advertisedTools = stringArray(record.advertisedTools)
  const specialistTools = stringArray(record.specialistTools)
  const absentRoles = stringArray(record.absentRoles)
  if (advertisedTools === null || specialistTools === null || absentRoles === null) {
    return standardCapabilities(profile)
  }
  const capabilityMatrix =
    normalizeRoleMatrix(record.capabilityMatrix) ?? SPECIALIST_ROLE_MATRIX
  const catalogIdentitiesValue =
    normalizeCatalogIdentities(record.catalogIdentities) ?? catalogIdentities()
  const catalogFingerprint =
    typeof record.catalogFingerprint === 'string' &&
    record.catalogFingerprint.length > 0
      ? record.catalogFingerprint
      : catalogIdentityFor(profile, catalogIdentitiesValue).catalogFingerprint
  const configErrorRecord = asRecord(record.configError)
  const configError =
    typeof configErrorRecord.code === 'string' &&
    typeof configErrorRecord.message === 'string'
      ? { code: configErrorRecord.code, message: configErrorRecord.message }
      : undefined
  return {
    catalogProfile: profile,
    baseToolCount:
      typeof record.baseToolCount === 'number'
        ? record.baseToolCount
        : baseTools(profile).length,
    catalogFingerprint,
    catalogIdentities: catalogIdentitiesValue,
    advertisedTools,
    specialistTools,
    mode:
      record.mode === 'staged-single-context' ||
      record.mode === 'role-filtered' ||
      record.mode === 'isolated-specialists'
        ? record.mode
        : 'standard',
    configuration:
      record.configuration === 'configured' || record.configuration === 'invalid'
        ? record.configuration
        : 'unconfigured',
    ...(typeof record.role === 'string' && record.role.length > 0
      ? { role: record.role }
      : {}),
    roleConfigured: record.roleConfigured === true,
    readOnly: record.readOnly === true,
    enforcement:
      record.enforcement === 'guidance-only' ||
      record.enforcement === 'role-enforced' ||
      record.enforcement === 'host-orchestrated'
        ? record.enforcement
        : 'none',
    reviewAvailable: record.reviewAvailable === true,
    writerOwnership:
      record.writerOwnership === 'one-delegated-writer' ||
      record.writerOwnership === 'no-authoring-writer' ||
      record.writerOwnership === 'host-coordinated-one-writer'
        ? record.writerOwnership
        : 'single-native-grant',
    requiresHostOrchestration: record.requiresHostOrchestration === true,
    singleSessionLaunchable: record.singleSessionLaunchable !== false,
    absentRoles,
    ...(configError !== undefined ? { configError } : {}),
    capabilityMatrix,
  }
}

export function profileFromSetupCommand(
  command: McpSetupCommand,
): McpCatalogProfile {
  if (command.status !== 'ready') {
    return 'compact'
  }
  return profileFromArgs(command.args)
}

/**
 * Align the bounded capability summary with the selected external catalog
 * profile while preserving mode, role configuration, enforcement, review and
 * writer ownership.
 */
export function capabilitiesForProfile(
  capabilities: McpSetupCapabilities,
  profile: McpCatalogProfile,
): McpSetupCapabilities {
  const base = baseTools(profile)
  const role = capabilities.role === undefined ? null : roleRow(capabilities.role)
  const specialistMode =
    capabilities.mode === 'staged-single-context' ||
    capabilities.mode === 'role-filtered'
  const specialist = specialistMode
    ? capabilities.specialistTools.length > 0
      ? [...capabilities.specialistTools]
      : specialistTools()
    : [...capabilities.specialistTools]
  let advertisedTools: string[]
  if (
    capabilities.configuration === 'invalid' ||
    capabilities.mode === 'isolated-specialists'
  ) {
    advertisedTools = []
  } else if (capabilities.mode === 'role-filtered') {
    const narrowed =
      profile === 'compact' && role !== null
        ? base.filter((name) => role.allowedTools.includes(name))
        : base
    advertisedTools = [...narrowed, ...specialist]
  } else if (capabilities.mode === 'staged-single-context') {
    advertisedTools = [...base, ...specialist]
  } else {
    advertisedTools = base
  }
  const identities =
    capabilities.catalogIdentities !== undefined &&
    capabilities.catalogIdentities.length > 0
      ? capabilities.catalogIdentities
      : catalogIdentities()
  const identity = catalogIdentityFor(profile, identities)
  return {
    ...capabilities,
    catalogProfile: profile,
    baseToolCount: base.length,
    catalogFingerprint: identity.catalogFingerprint,
    catalogIdentities: identities.map((row) => ({
      ...row,
      profileArgs: [...row.profileArgs],
    })),
    advertisedTools,
    specialistTools: specialist,
    absentRoles: [...capabilities.absentRoles],
    capabilityMatrix: capabilities.capabilityMatrix.map((row) => ({
      ...row,
      allowedTools: [...row.allowedTools],
      authoringPaths: [...row.authoringPaths],
    })),
    ...(capabilities.configError !== undefined
      ? { configError: { ...capabilities.configError } }
      : {}),
  }
}

export interface McpSetupReady {
  status: 'ready'
  executable: string
  args: string[]
  development: boolean
}

export interface McpSetupUnavailable {
  status: 'unavailable'
  code: string
  message: string
  development: boolean
}

export type McpSetupCommand = McpSetupReady | McpSetupUnavailable

export interface OpenCodeLocalServer {
  type: 'local'
  command: string[]
  codemode: false
}

export interface OpenCodeConfig {
  $schema: string
  mcp: {
    servers: {
      [OPEN_CODE_SERVER_NAME]: OpenCodeLocalServer
    }
  }
}

export interface SetupField {
  label: string
  value: string
}

export interface ClipboardLike {
  writeText(text: string): Promise<void>
}

export type SceneAccessClient = Pick<
  DesktopSceneClient,
  'getState' | 'subscribe' | 'revoke'
>

export type AgentAccessSetup =
  | { status: 'loading' }
  | { status: 'ready'; command: McpSetupReady }
  | { status: 'unavailable'; command: McpSetupUnavailable }
  | { status: 'error'; message: string }

export interface AgentAccessSnapshot {
  scene: DesktopSceneClientState
  setup: AgentAccessSetup
  capabilities: McpSetupCapabilities
  selectedProfile: McpCatalogProfile
  disconnecting: boolean
  copied: boolean
  error: string | null
}

export interface AgentAccessController {
  getState(): AgentAccessSnapshot
  subscribe(listener: (state: AgentAccessSnapshot) => void): () => void
  refreshSetup(): Promise<void>
  selectProfile(profile: McpCatalogProfile): void
  disconnect(grantId: string): Promise<void>
  copySetup(): Promise<void>
  dispose(): void
}

export interface AgentAccessControllerOptions {
  client: SceneAccessClient
  /** Reads the `mcp_setup_command` Tauri command in production. */
  loadSetup?: () => Promise<unknown>
  /** Reads the read-only `mcp_setup_capabilities` command in production. */
  loadCapabilities?: () => Promise<unknown>
  clipboard?: ClipboardLike | null
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function messageOf(cause: unknown, fallback: string): string {
  if (typeof cause === 'string' && cause.trim().length > 0) {
    return cause
  }
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message
  }
  return fallback
}

/**
 * Accept only the two documented packaged-command shapes. Anything else is a
 * readable incompatibility instead of an optimistic setup string.
 */
export function normalizeMcpSetup(value: unknown): McpSetupCommand {
  const record = asRecord(value)
  if (
    record.status === 'ready' &&
    typeof record.executable === 'string' &&
    record.executable.length > 0 &&
    Array.isArray(record.args) &&
    record.args.every((arg) => typeof arg === 'string')
  ) {
    return {
      status: 'ready',
      executable: record.executable,
      args: record.args as string[],
      development: record.development === true,
    }
  }
  if (record.status === 'unavailable') {
    return {
      status: 'unavailable',
      code:
        typeof record.code === 'string' ? record.code : 'mcp-sidecar-missing',
      message:
        typeof record.message === 'string'
          ? record.message
          : 'The bundled MCP helper could not be resolved.',
      development: record.development === true,
    }
  }
  return {
    status: 'unavailable',
    code: 'mcp-setup-incompatible',
    message:
      'This app returned an unexpected MCP setup shape. Reinstall the current build.',
    development: false,
  }
}

/** Build the OpenCode v2.3.2 local-server configuration for this app. */
export function openCodeConfig(command: McpSetupReady): OpenCodeConfig {
  return {
    $schema: 'https://opencode.ai/config.json',
    mcp: {
      servers: {
        [OPEN_CODE_SERVER_NAME]: {
          type: 'local',
          command: [command.executable, ...command.args],
          codemode: false,
        },
      },
    },
  }
}

/**
 * Serialized JSON keeps the executable as one array element. Spaces stay
 * literal and backslashes/quotes are escaped by `JSON.stringify`.
 */
export function serializeOpenCodeConfig(command: McpSetupReady): string {
  return JSON.stringify(openCodeConfig(command), null, 2)
}

/** Host-neutral labels for manual copying when the clipboard is unavailable. */
export function setupFields(
  command: McpSetupReady,
  identity?: McpCatalogIdentity,
): SetupField[] {
  const config = openCodeConfig(command)
  const server = config.mcp.servers[OPEN_CODE_SERVER_NAME]
  const profile = profileFromArgs(server.command.slice(1))
  const resolved = identity ?? catalogIdentityFor(profile)
  return [
    { label: 'Config root', value: 'mcp.servers' },
    { label: 'Server name', value: OPEN_CODE_SERVER_NAME },
    { label: 'Type', value: server.type },
    { label: 'Command (JSON array)', value: JSON.stringify(server.command) },
    { label: 'Codemode', value: String(server.codemode) },
    {
      label: 'Catalog profile',
      value:
        profile === 'compact'
          ? 'compact (explicit --profile compact)'
          : 'full (explicit --profile full)',
    },
    {
      label: 'Diagnostic catalog identity',
      value: `catalogProfile=${profile}, baseTools=${resolved.baseToolCount}, catalogFingerprint=${resolved.catalogFingerprint}`,
    },
    {
      label: 'Diagnostic check',
      value: `npm run mcp:verify -- --config opencode.json --catalog-profile ${profile}`,
    },
  ]
}

/** Short stable suffix for the displayed session ID. */
export function shortId(value: string): string {
  const compact = value.replace(/[^a-zA-Z0-9]/g, '')
  if (compact.length <= 6) {
    return compact
  }
  return compact.slice(-6)
}

function defaultClipboard(): ClipboardLike | null {
  if (typeof navigator === 'undefined') {
    return null
  }
  const clipboard = navigator.clipboard
  if (clipboard === undefined || typeof clipboard.writeText !== 'function') {
    return null
  }
  return clipboard
}

function cloneSnapshot(snapshot: AgentAccessSnapshot): AgentAccessSnapshot {
  return {
    ...snapshot,
    capabilities: {
      ...snapshot.capabilities,
      advertisedTools: [...snapshot.capabilities.advertisedTools],
      specialistTools: [...snapshot.capabilities.specialistTools],
      absentRoles: [...snapshot.capabilities.absentRoles],
      ...(snapshot.capabilities.catalogIdentities !== undefined
        ? {
            catalogIdentities: snapshot.capabilities.catalogIdentities.map(
              (row) => ({ ...row, profileArgs: [...row.profileArgs] }),
            ),
          }
        : {}),
      capabilityMatrix: snapshot.capabilities.capabilityMatrix.map((row) => ({
        ...row,
        allowedTools: [...row.allowedTools],
        authoringPaths: [...row.authoringPaths],
      })),
      ...(snapshot.capabilities.configError !== undefined
        ? { configError: { ...snapshot.capabilities.configError } }
        : {}),
    },
    scene: {
      ...snapshot.scene,
      activeGrant:
        snapshot.scene.activeGrant === null
          ? null
          : { ...snapshot.scene.activeGrant },
    },
  }
}

export function createAgentAccessController(
  options: AgentAccessControllerOptions,
): AgentAccessController {
  const {
    client,
    loadSetup = async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke('mcp_setup_command')
    },
    loadCapabilities = async () => {
      const { invoke } = await import('@tauri-apps/api/core')
      return invoke('mcp_setup_capabilities')
    },
    clipboard = defaultClipboard(),
  } = options

  const listeners = new Set<(state: AgentAccessSnapshot) => void>()
  let disposed = false
  let profileSelectedByUser = false
  let selectedProfile: McpCatalogProfile = 'compact'
  let snapshot: AgentAccessSnapshot = {
    scene: client.getState(),
    setup: { status: 'loading' },
    capabilities: standardCapabilities('compact'),
    selectedProfile,
    disconnecting: false,
    copied: false,
    error: null,
  }

  function publish(patch: Partial<AgentAccessSnapshot>): void {
    if (disposed) {
      return
    }
    snapshot = { ...snapshot, ...patch }
    for (const listener of listeners) {
      listener(cloneSnapshot(snapshot))
    }
  }

  const unsubscribeScene = client.subscribe((scene) => {
    publish({ scene: { ...scene } })
  })

  async function refreshSetup(): Promise<void> {
    publish({ setup: { status: 'loading' }, error: null, copied: false })
    const capabilitiesPromise = loadCapabilities().catch(() => null)
    try {
      const rawCommand = normalizeMcpSetup(await loadSetup())
      const loadedProfile = profileFromSetupCommand(rawCommand)
      if (!profileSelectedByUser) {
        selectedProfile = loadedProfile
      }
      const command = setupForProfile(rawCommand, selectedProfile)
      const rawCapabilities = await capabilitiesPromise
      let capabilities =
        rawCapabilities === null
          ? standardCapabilities(loadedProfile)
          : normalizeCapabilities(rawCapabilities, loadedProfile)
      if (profileSelectedByUser) {
        capabilities = capabilitiesForProfile(capabilities, selectedProfile)
      }
      if (command.status === 'ready') {
        publish({
          setup: { status: 'ready', command },
          capabilities,
          selectedProfile,
        })
      } else {
        publish({
          setup: { status: 'unavailable', command },
          capabilities,
          selectedProfile,
        })
      }
    } catch (cause) {
      publish({
        setup: {
          status: 'error',
          message: messageOf(cause, 'Could not read the bundled MCP command.'),
        },
      })
    }
  }

  function selectProfile(profile: McpCatalogProfile): void {
    profileSelectedByUser = true
    selectedProfile = profile
    const setup: AgentAccessSetup =
      snapshot.setup.status === 'ready'
        ? {
            status: 'ready',
            command: commandForProfile(snapshot.setup.command, profile),
          }
        : snapshot.setup
    publish({
      selectedProfile: profile,
      setup,
      capabilities: capabilitiesForProfile(snapshot.capabilities, profile),
      copied: false,
      error: null,
    })
  }

  async function disconnect(grantId: string): Promise<void> {
    if (snapshot.disconnecting) {
      return
    }
    publish({ disconnecting: true, error: null })
    try {
      await client.revoke(grantId)
    } catch (cause) {
      publish({
        error: messageOf(
          cause,
          'Could not disconnect this session. It may already have ended.',
        ),
      })
    } finally {
      publish({ disconnecting: false })
    }
  }

  async function copySetup(): Promise<void> {
    const setup = snapshot.setup
    if (setup.status !== 'ready') {
      publish({ copied: false })
      return
    }
    if (clipboard === null) {
      publish({
        copied: false,
        error:
          'Clipboard is unavailable. Select the setup JSON below to copy it manually.',
      })
      return
    }
    try {
      await clipboard.writeText(serializeOpenCodeConfig(setup.command))
      publish({ copied: true, error: null })
    } catch (cause) {
      publish({
        copied: false,
        error: messageOf(
          cause,
          'Copy failed. Select the setup JSON below to copy it manually.',
        ),
      })
    }
  }

  return {
    // The snapshot object is replaced on every publish, so it is already a
    // stable identity for `useSyncExternalStore`. Cloning here would make the
    // store appear changed forever.
    getState: () => snapshot,
    subscribe(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    refreshSetup,
    selectProfile,
    disconnect,
    copySetup,
    dispose() {
      disposed = true
      listeners.clear()
      unsubscribeScene()
    },
  }
}
