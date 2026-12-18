/**
 * Versioned aggregate schema for host capability and result-channel visibility
 * observations (lowpoly-modler-xzvi.2 / C2).
 *
 * Only sanitized enum/count fields are accepted. Prompts, payloads, tool
 * arguments, file paths, credentials and free-form scene or model text are not
 * representable; unknown fields are rejected without echoing their names or
 * values. Null counts mean "not observed", never zero.
 */

export const HOST_VISIBILITY_SCHEMA_VERSION = 1
export const HOST_VISIBILITY_REPORT_VERSION = 'host-visibility-v1'

export const HOST_CLIENT_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const HOST_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z._+-]{0,31}$/
const SENSITIVE_VALUE_PATTERN =
  /(?:^|[._-])(?:sk|pk|rk|ghp|gho|xox[baprs])[-_]|secret|password|token|credential|api[-_]?key|bearer\s|\/(?:Users|home|private|var|tmp)\//i

export const ISOLATED_REQUEST_SUPPORT = ['supported', 'unsupported', 'unknown']
export const SERVER_ATTRIBUTION = [
  'trusted-call-identity',
  'unavailable',
  'opaque',
  'unknown',
]
export const CHANNEL_VISIBILITY = ['text', 'structured', 'both', 'neither', 'unknown']
export const DISCOVERY_MODES = ['eager', 'deferred', 'unknown']
export const OBSERVATION_LAYERS = [
  'hook-visible',
  'outgoing-model-request-observed',
  'provider-unknown',
]
export const EVIDENCE_SOURCES = ['local-sink', 'hook-event', 'unavailable']
export const UNKNOWN_ASPECTS = [
  'isolated-request-support',
  'server-attribution',
  'channel-visibility',
  'copies-per-call',
  'history',
  'tool-discovery',
  'outgoing-model-request',
]
export const HISTORY_STAGES = ['firstContinuation', 'subsequentTurn', 'compaction']
export const HISTORY_STATUSES = ['observed', 'unknown']

const RESULT_FIELDS = new Set([
  'schemaVersion',
  'client',
  'version',
  'adapterVersion',
  'isolatedRequestSupport',
  'serverAttribution',
  'channelVisibility',
  'copiesPerCall',
  'history',
  'toolDiscovery',
  'observationLayer',
  'evidenceSource',
  'unknown',
])

const CHANNEL_FIELDS = new Set(['text', 'structured', 'classification'])
const COPIES_FIELDS = new Set(['text', 'structured', 'total'])
const HISTORY_STAGE_FIELDS = new Set(['status', 'text', 'structured', 'total'])
const DISCOVERY_FIELDS = new Set([
  'mode',
  'catalogVisible',
  'deferredDiscovery',
  'toolsListed',
])

function fail() {
  throw new TypeError('invalid host visibility result')
}

function plainObject(value, fields) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    fail()
  }
  const keys = Object.keys(value)
  if (keys.length !== fields.size) fail()
  for (const key of keys) {
    if (!fields.has(key)) fail()
  }
  return value
}

function enumValue(value, allowed) {
  if (typeof value !== 'string' || !allowed.includes(value)) fail()
  return value
}

function nullableBoolean(value) {
  if (value === null) return null
  if (typeof value !== 'boolean') fail()
  return value
}

function nullableCount(value) {
  if (value === null) return null
  if (!Number.isSafeInteger(value) || value < 0) fail()
  return value
}

function sanitizeChannelVisibility(input) {
  plainObject(input, CHANNEL_FIELDS)
  const text = nullableBoolean(input.text)
  const structured = nullableBoolean(input.structured)
  const classification = enumValue(input.classification, CHANNEL_VISIBILITY)
  if (text !== null && structured !== null) {
    const expected =
      text && structured
        ? 'both'
        : text
          ? 'text'
          : structured
            ? 'structured'
            : 'neither'
    if (classification !== expected) fail()
  } else if (classification !== 'unknown') {
    fail()
  }
  return { text, structured, classification }
}

function validatedCounts(input, fields) {
  const text = nullableCount(input.text)
  const structured = nullableCount(input.structured)
  const total = nullableCount(input.total)
  if (text === null || structured === null || total === null) {
    if (!(text === null && structured === null && total === null)) fail()
    return { text: null, structured: null, total: null }
  }
  if (text + structured !== total) fail()
  return { text, structured, total }
}

function sanitizeCopiesPerCall(input) {
  plainObject(input, COPIES_FIELDS)
  return validatedCounts(input, COPIES_FIELDS)
}

function sanitizeHistoryStage(input) {
  plainObject(input, HISTORY_STAGE_FIELDS)
  const status = enumValue(input.status, HISTORY_STATUSES)
  const counts = validatedCounts(input, HISTORY_STAGE_FIELDS)
  const allNull =
    counts.text === null && counts.structured === null && counts.total === null
  if (status === 'observed' && allNull) fail()
  if (status === 'unknown' && !allNull) fail()
  return { status, ...counts }
}

function sanitizeHistory(input) {
  const fields = new Set(HISTORY_STAGES)
  plainObject(input, fields)
  const history = {}
  for (const stage of HISTORY_STAGES) {
    history[stage] = sanitizeHistoryStage(input[stage])
  }
  return history
}

function sanitizeToolDiscovery(input) {
  plainObject(input, DISCOVERY_FIELDS)
  const mode = enumValue(input.mode, DISCOVERY_MODES)
  const catalogVisible = nullableBoolean(input.catalogVisible)
  const deferredDiscovery = nullableBoolean(input.deferredDiscovery)
  const toolsListed = nullableCount(input.toolsListed)
  if (mode === 'unknown') {
    if (
      catalogVisible !== null ||
      deferredDiscovery !== null ||
      toolsListed !== null
    ) {
      fail()
    }
  } else {
    if (
      typeof catalogVisible !== 'boolean' ||
      typeof deferredDiscovery !== 'boolean' ||
      toolsListed === null
    ) {
      fail()
    }
    if (mode === 'deferred' && deferredDiscovery !== true) fail()
    if (mode === 'eager' && deferredDiscovery !== false) fail()
  }
  return { mode, catalogVisible, deferredDiscovery, toolsListed }
}

/** Derive the explicit unknown-aspect list for a partial capability row. */
export function computeUnknownAspects(row) {
  const aspects = []
  if (row.isolatedRequestSupport === 'unknown') {
    aspects.push('isolated-request-support')
  }
  if (row.serverAttribution === 'unknown') aspects.push('server-attribution')
  if (row.channelVisibility?.classification === 'unknown') {
    aspects.push('channel-visibility')
  }
  if (row.copiesPerCall?.total === null) aspects.push('copies-per-call')
  if (
    row.history &&
    HISTORY_STAGES.some((stage) => row.history[stage]?.status === 'unknown')
  ) {
    aspects.push('history')
  }
  if (row.toolDiscovery?.mode === 'unknown') aspects.push('tool-discovery')
  if (row.observationLayer !== 'outgoing-model-request-observed') {
    aspects.push('outgoing-model-request')
  }
  return aspects.sort()
}

function sanitizeUnknownList(value) {
  if (!Array.isArray(value) || value.length > UNKNOWN_ASPECTS.length) fail()
  const seen = new Set()
  const list = value.map((item) => {
    const aspect = enumValue(item, UNKNOWN_ASPECTS)
    if (seen.has(aspect)) fail()
    seen.add(aspect)
    return aspect
  })
  return list.sort()
}

export function sanitizeHostVisibilityResult(input) {
  plainObject(input, RESULT_FIELDS)
  if (input.schemaVersion !== HOST_VISIBILITY_SCHEMA_VERSION) fail()
  if (typeof input.client !== 'string' || !HOST_CLIENT_PATTERN.test(input.client)) {
    fail()
  }
  if (typeof input.version !== 'string' || !HOST_VERSION_PATTERN.test(input.version)) {
    fail()
  }
  if (SENSITIVE_VALUE_PATTERN.test(input.client) || SENSITIVE_VALUE_PATTERN.test(input.version)) {
    fail()
  }
  const adapterVersion =
    input.adapterVersion === null
      ? null
      : typeof input.adapterVersion === 'string' &&
          HOST_CLIENT_PATTERN.test(input.adapterVersion) &&
          !SENSITIVE_VALUE_PATTERN.test(input.adapterVersion)
        ? input.adapterVersion
        : fail()
  const clean = {
    schemaVersion: HOST_VISIBILITY_SCHEMA_VERSION,
    client: input.client,
    version: input.version,
    adapterVersion,
    isolatedRequestSupport: enumValue(
      input.isolatedRequestSupport,
      ISOLATED_REQUEST_SUPPORT,
    ),
    serverAttribution: enumValue(input.serverAttribution, SERVER_ATTRIBUTION),
    channelVisibility: sanitizeChannelVisibility(input.channelVisibility),
    copiesPerCall: sanitizeCopiesPerCall(input.copiesPerCall),
    history: sanitizeHistory(input.history),
    toolDiscovery: sanitizeToolDiscovery(input.toolDiscovery),
    observationLayer: enumValue(input.observationLayer, OBSERVATION_LAYERS),
    evidenceSource: enumValue(input.evidenceSource, EVIDENCE_SOURCES),
    unknown: sanitizeUnknownList(input.unknown),
  }

  const layerForEvidence = {
    'local-sink': 'outgoing-model-request-observed',
    'hook-event': 'hook-visible',
    unavailable: 'provider-unknown',
  }
  if (layerForEvidence[clean.evidenceSource] !== clean.observationLayer) fail()
  if (
    clean.observationLayer === 'hook-visible' &&
    (clean.channelVisibility.classification !== 'unknown' ||
      clean.copiesPerCall.total !== null ||
      HISTORY_STAGES.some((stage) => clean.history[stage].status !== 'unknown'))
  ) {
    // A hook event alone never proves what a provider model request carried.
    fail()
  }
  if (
    clean.observationLayer === 'provider-unknown' &&
    clean.channelVisibility.classification !== 'unknown'
  ) {
    fail()
  }
  const expected = computeUnknownAspects(clean)
  if (JSON.stringify(expected) !== JSON.stringify(clean.unknown)) fail()
  return clean
}

export function buildHostVisibilityReport(rows) {
  if (!Array.isArray(rows) || rows.length > 64) {
    throw new TypeError('invalid host visibility report')
  }
  return {
    schemaVersion: HOST_VISIBILITY_SCHEMA_VERSION,
    reportVersion: HOST_VISIBILITY_REPORT_VERSION,
    hosts: rows.map((row) => sanitizeHostVisibilityResult(row)),
  }
}

function formatCount(value) {
  return value === null ? 'unknown' : String(value)
}

export function formatHostVisibilityReport(report) {
  if (report === null || typeof report !== 'object' || Array.isArray(report)) {
    throw new TypeError('invalid host visibility report')
  }
  if (report.schemaVersion !== HOST_VISIBILITY_SCHEMA_VERSION) {
    throw new TypeError('invalid host visibility report')
  }
  if (report.reportVersion !== HOST_VISIBILITY_REPORT_VERSION) {
    throw new TypeError('invalid host visibility report')
  }
  if (!Array.isArray(report.hosts)) {
    throw new TypeError('invalid host visibility report')
  }
  const hosts = report.hosts.map((row) => sanitizeHostVisibilityResult(row))
  const lines = [
    `schema-version: ${report.schemaVersion}`,
    `report-version: ${report.reportVersion}`,
    `hosts: ${hosts.length}`,
  ]
  for (const host of hosts) {
    lines.push(
      `host: ${host.client}@${host.version}` +
        ` observation=${host.observationLayer}` +
        ` evidence=${host.evidenceSource}` +
        ` channels=${host.channelVisibility.classification}` +
        ` copies=${formatCount(host.copiesPerCall.total)}` +
        ` discovery=${host.toolDiscovery.mode}` +
        ` unknown=${host.unknown.length > 0 ? host.unknown.join(',') : 'none'}`,
    )
  }
  return lines.join('\n')
}
