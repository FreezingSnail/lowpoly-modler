/**
 * Explicit, manual enable/status/disable/removal for the opt-in OpenCode
 * context adapter. No automatic discovery, no default user-config writes.
 *
 * The helpers store a small deterministic manifest under
 * `<explicit profile dir>/opencode-context/state.json`. Paths inside OpenCode
 * automatic plugin discovery (`/.opencode/plugin` or `/.opencode/plugins`) and
 * the user's `~/.config` tree are refused unless explicitly overridden.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve, sep } from 'node:path'

import {
  OPENCODE_CONTEXT_ADAPTER_VERSION,
  VERIFIED_HOST_QUALIFICATION,
} from './adapter.mjs'

export const OPENCODE_CONTEXT_STATE_SCHEMA_VERSION = 1
export const OPENCODE_CONTEXT_STATE_DIR = 'opencode-context'
export const OPENCODE_CONTEXT_STATE_FILENAME = 'state.json'
export const OPENCODE_UNSUPPORTED_CAPABILITY =
  'isolated-per-MCP-result-context-copy-with-trusted-server-and-call-provenance'

const AUTO_DISCOVERY_PATH =
  /(?:^|[\\/])\.opencode[\\/]plugins?(?:[\\/]|$)/i

function resolveExplicitProfile(profileDir, { allowUserConfig = false } = {}) {
  if (
    typeof profileDir !== 'string' ||
    profileDir.trim().length === 0 ||
    profileDir.includes('\0')
  ) {
    throw new TypeError('an explicit profile directory is required')
  }
  const resolved = resolve(profileDir)
  if (AUTO_DISCOVERY_PATH.test(resolved)) {
    throw new Error('automatic plugin-discovery path is refused')
  }
  const userConfig = resolve(homedir(), '.config')
  if (
    !allowUserConfig &&
    (resolved === userConfig || resolved.startsWith(`${userConfig}${sep}`))
  ) {
    throw new Error('user config path is refused without explicit override')
  }
  return resolved
}

function stateFilePath(profileDir, options) {
  const resolved = resolveExplicitProfile(profileDir, options)
  return {
    profile: resolved,
    dir: join(resolved, OPENCODE_CONTEXT_STATE_DIR),
    file: join(resolved, OPENCODE_CONTEXT_STATE_DIR, OPENCODE_CONTEXT_STATE_FILENAME),
  }
}

function normalizeServers(approvedServers) {
  if (!Array.isArray(approvedServers) || approvedServers.length === 0) {
    throw new TypeError('approvedServers must be a non-empty array')
  }
  const normalized = []
  for (const entry of approvedServers) {
    if (
      entry === null ||
      typeof entry !== 'object' ||
      Array.isArray(entry) ||
      typeof entry.name !== 'string' ||
      entry.name.length === 0 ||
      typeof entry.version !== 'string' ||
      entry.version.length === 0 ||
      typeof entry.identity !== 'string' ||
      entry.identity.length === 0
    ) {
      throw new TypeError('invalid approved server descriptor')
    }
    normalized.push({
      name: entry.name,
      version: entry.version,
      identity: entry.identity,
    })
  }
  return normalized
}

function buildState({ enabled, approvedServers }) {
  return {
    schemaVersion: OPENCODE_CONTEXT_STATE_SCHEMA_VERSION,
    adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
    enabled,
    productionDefault: 'disabled',
    automaticDiscovery: false,
    manifestOnly: true,
    qualification: VERIFIED_HOST_QUALIFICATION,
    approvedServers: normalizeServers(approvedServers),
  }
}

function validStoredState(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false
  }
  if (value.schemaVersion !== OPENCODE_CONTEXT_STATE_SCHEMA_VERSION) return false
  if (value.adapterVersion !== OPENCODE_CONTEXT_ADAPTER_VERSION) return false
  if (typeof value.enabled !== 'boolean') return false
  if (value.productionDefault !== 'disabled') return false
  if (value.automaticDiscovery !== false) return false
  if (value.manifestOnly !== true) return false
  const qualification = value.qualification
  if (
    qualification === null ||
    typeof qualification !== 'object' ||
    Array.isArray(qualification) ||
    qualification.id !== VERIFIED_HOST_QUALIFICATION.id ||
    qualification.host !== VERIFIED_HOST_QUALIFICATION.host ||
    qualification.version !== VERIFIED_HOST_QUALIFICATION.version ||
    qualification.hookVersion !== VERIFIED_HOST_QUALIFICATION.hookVersion ||
    qualification.capability !== VERIFIED_HOST_QUALIFICATION.capability
  ) {
    return false
  }
  try {
    normalizeServers(value.approvedServers)
  } catch {
    return false
  }
  return true
}

/** Read the explicit profile manifest. Malformed state stays disabled. */
export function loadState({ profileDir, allowUserConfig = false } = {}) {
  const paths = stateFilePath(profileDir, { allowUserConfig })
  if (!existsSync(paths.file)) {
    return {
      installed: false,
      valid: true,
      enabled: false,
      state: null,
    }
  }
  try {
    const parsed = JSON.parse(readFileSync(paths.file, 'utf8'))
    if (!validStoredState(parsed)) {
      return {
        installed: true,
        valid: false,
        enabled: false,
        error: 'malformed-state',
        state: null,
      }
    }
    return {
      installed: true,
      valid: true,
      enabled: parsed.enabled === true,
      state: {
        ...parsed,
        approvedServers: normalizeServers(parsed.approvedServers),
      },
    }
  } catch {
    return {
      installed: true,
      valid: false,
      enabled: false,
      error: 'malformed-state',
      state: null,
    }
  }
}

/** Runtime adapter config; default disabled, malformed/missing stays off. */
export function loadRuntimeConfig({ profileDir, allowUserConfig = false } = {}) {
  const loaded = loadState({ profileDir, allowUserConfig })
  if (!loaded.valid || loaded.state === null || loaded.state.enabled !== true) {
    return { enabled: false, approvedServers: [] }
  }
  return {
    enabled: true,
    approvedServers: loaded.state.approvedServers.map((entry) => ({ ...entry })),
  }
}

export function getStatus({
  profileDir,
  allowUserConfig = false,
  opencodeVersion = '2.5.1',
} = {}) {
  const loaded = loadState({ profileDir, allowUserConfig })
  const opencodeUnsupported = opencodeVersion === '2.5.1'
  return {
    schemaVersion: OPENCODE_CONTEXT_STATE_SCHEMA_VERSION,
    adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
    production: 'off',
    productionDefault: 'disabled',
    automaticDiscovery: false,
    manualEnableRequired: true,
    stateFile: `${OPENCODE_CONTEXT_STATE_DIR}/${OPENCODE_CONTEXT_STATE_FILENAME}`,
    installed: loaded.installed,
    stateValid: loaded.valid,
    enabled: loaded.valid && loaded.enabled === true,
    ...(loaded.error ? { stateError: loaded.error } : {}),
    approvedServerCount:
      loaded.state === null ? 0 : loaded.state.approvedServers.length,
    qualification: VERIFIED_HOST_QUALIFICATION,
    qualifiedRealHosts: [],
    opencode: {
      client: 'opencode',
      version: opencodeVersion,
      status: opencodeUnsupported ? 'unsupported' : 'unsupported',
      capability: OPENCODE_UNSUPPORTED_CAPABILITY,
      observationLayer: 'provider-unknown',
      evidenceSource: 'read-only-local-binary-inspection',
    },
  }
}

export function enable({
  profileDir,
  approvedServers,
  allowUserConfig = false,
} = {}) {
  const paths = stateFilePath(profileDir, { allowUserConfig })
  const state = buildState({ enabled: true, approvedServers })
  mkdirSync(paths.dir, { recursive: true })
  writeFileSync(paths.file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  return getStatus({ profileDir, allowUserConfig })
}

export function disable({ profileDir, allowUserConfig = false } = {}) {
  const paths = stateFilePath(profileDir, { allowUserConfig })
  const loaded = loadState({ profileDir, allowUserConfig })
  if (loaded.state !== null) {
    const state = buildState({
      enabled: false,
      approvedServers: loaded.state.approvedServers,
    })
    mkdirSync(paths.dir, { recursive: true })
    writeFileSync(paths.file, `${JSON.stringify(state, null, 2)}\n`, 'utf8')
  }
  return getStatus({ profileDir, allowUserConfig })
}

export function remove({ profileDir, allowUserConfig = false } = {}) {
  const paths = stateFilePath(profileDir, { allowUserConfig })
  const existed = existsSync(paths.file)
  rmSync(paths.file, { force: true })
  try {
    rmdirSync(paths.dir)
  } catch {
    // Directory absent or not empty: keep it untouched.
  }
  return {
    removed: existed,
    status: getStatus({ profileDir, allowUserConfig }),
  }
}
