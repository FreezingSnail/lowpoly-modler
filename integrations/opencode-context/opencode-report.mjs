/**
 * Deterministic unsupported-host report for OpenCode v2.5.1 (C6).
 *
 * Production stays off because no real host currently qualifies for an
 * isolated per-MCP-result context copy with trusted server/call provenance.
 * This builder is deterministic and read-only; it makes zero provider calls,
 * touches no user config and records no prompts, payloads, private paths or
 * secrets.
 */
import { buildOpenCodeDisposition } from '../../scripts/benchmark/host-visibility-probe.mjs'
import {
  OPENCODE_CONTEXT_ADAPTER_VERSION,
  SUPPORTED_HOOK_KIND,
  SUPPORTED_HOOK_VERSION,
  VERIFIED_HOST_QUALIFICATION,
} from './adapter.mjs'

export const OPENCODE_UNSUPPORTED_REPORT_VERSION =
  'opencode-context-unsupported-report-v1'
export const OPENCODE_UNSUPPORTED_REPORT_FILENAME =
  'opencode-2.5.1-unsupported-report.json'
export const OPENCODE_REPORT_VERSION = '2.5.1'
export const OPENCODE_REPORT_COMMAND =
  'node integrations/opencode-context/cli.mjs report --version 2.5.1 --out integrations/opencode-context/opencode-2.5.1-unsupported-report.json'

export function buildOpenCodeUnsupportedReport({
  version = OPENCODE_REPORT_VERSION,
} = {}) {
  if (typeof version !== 'string' || version.length === 0) {
    throw new TypeError('invalid opencode version')
  }
  const c2 = buildOpenCodeDisposition({ version })
  return {
    schemaVersion: 1,
    reportVersion: OPENCODE_UNSUPPORTED_REPORT_VERSION,
    adapterVersion: OPENCODE_CONTEXT_ADAPTER_VERSION,
    reproducibleCommand: OPENCODE_REPORT_COMMAND,
    scope: {
      providerCalls: 0,
      userConfigChanges: false,
      liveProjectWrites: false,
      readOnly: true,
      deterministic: true,
    },
    qualification: {
      production: 'off',
      enabledByDefault: false,
      automaticDiscovery: false,
      manualEnableRequired: true,
      qualifiedRealHosts: [],
      activationGate: {
        explicitEnabledConfig: true,
        verifiedV2SessionContextHook: true,
        requiredHookKind: SUPPORTED_HOOK_KIND,
        requiredHookVersion: SUPPORTED_HOOK_VERSION,
        requiredCapability: VERIFIED_HOST_QUALIFICATION.capability,
        requiresQualifiedHost: true,
        requiresTrustedServerIdentity: true,
        requiresOriginatingToolCallAttribution: true,
        requiresExactEligibility: true,
      },
      verifiedSyntheticQualification: VERIFIED_HOST_QUALIFICATION,
      note: 'Only the disposable synthetic V2-hook host in tests qualifies; no real host, including OpenCode v2.5.1, qualifies. Production remains disabled by default.',
    },
    opencode: c2.disposition,
    capabilityRow: c2.capabilityRow,
    unsupportedCapability: c2.disposition.capability,
    reasons: [
      'OpenCode v2.5.1 session.hook("context") mutates session-wide request messages with providerID filtering only.',
      'No documented per-MCP-server, per-tool-call isolated request copy or structuredContent provenance contract is exposed.',
      'No provider-free isolated request probe or credentials were used; outgoing visibility stays explicitly unknown.',
      'Unsupported and uncertain paths stay byte-identical pass-through with canonical JSON.',
    ],
    rollback: {
      adapterDisabledByDefault: true,
      manualExplicitToggleOnly: true,
      automaticDiscovery: false,
      userConfigTouched: false,
      removalHelper: 'remove({profileDir}) / cli.mjs remove --profile <explicit-dir>',
    },
  }
}

export function serializeOpenCodeUnsupportedReport(report) {
  return `${JSON.stringify(report, null, 2)}\n`
}
