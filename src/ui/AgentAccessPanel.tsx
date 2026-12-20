/**
 * Project access controls for the packaged desktop app.
 *
 * Local clients connect to this window and project generation through the
 * Rust-backed scene client. The browser-only bridge panel
 * is mounted separately and never reaches this component.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  catalogIdentityFor,
  createAgentAccessController,
  serializeOpenCodeConfig,
  setupFields,
  shortId,
  type AgentAccessController,
  type AgentAccessSnapshot,
  type McpCatalogProfile,
  type McpSetupUnavailable,
  type SceneAccessClient,
} from './agentAccess'

export interface AgentAccessPanelViewProps {
  snapshot: AgentAccessSnapshot
  onDisconnect: (grantId: string) => void
  onCopy: () => void
  onSelectProfile?: (profile: McpCatalogProfile) => void
  onRefresh?: () => void
}

function statusLabel(snapshot: AgentAccessSnapshot): string {
  if (snapshot.scene.activeGrant !== null) {
    return 'Connected'
  }
  if (snapshot.scene.status === 'error') {
    return 'Unavailable'
  }
  if (snapshot.scene.status === 'idle') {
    return 'Connecting'
  }
  return 'Disconnected'
}

function recoveryMessage(command: McpSetupUnavailable): string {
  if (command.code === 'mcp-setup-incompatible') {
    return `${command.message} Reinstall the current desktop build to restore the helper.`
  }
  if (command.development) {
    return `This development build has no staged MCP helper. Run npm run desktop:dev or npm run desktop:build, then reopen this project. ${command.message}`
  }
  return `The bundled MCP helper is missing or not executable. Reinstall the app from a fresh build, then reopen this project. ${command.message}`
}

function profileLabel(snapshot: AgentAccessSnapshot): string {
  const profile = snapshot.capabilities.catalogProfile
  const count = snapshot.capabilities.baseToolCount
  return profile === 'compact'
    ? `Compact (${count}-tool catalog; in-app ACP selects compact explicitly)`
    : `Full (${count}-tool default catalog)`
}

function startupProfileLabel(profile: McpCatalogProfile): string {
  return profile === 'compact'
    ? 'Compact — explicit --profile compact (21-tool catalog)'
    : 'Full — verified helper default, no --profile flag (13-tool catalog)'
}

function startupFlagDescription(profile: McpCatalogProfile): string {
  return profile === 'compact'
    ? 'explicit --profile compact argv'
    : 'verified helper defaults (empty argv)'
}

function modeLabel(snapshot: AgentAccessSnapshot): string {
  const capabilities = snapshot.capabilities
  if (capabilities.configuration === 'invalid') {
    return 'Invalid trusted configuration (fails closed)'
  }
  switch (capabilities.mode) {
    case 'staged-single-context':
      return 'Guided single-context (mode B; no fixed role)'
    case 'role-filtered':
      return `Role-filtered specialist${capabilities.role ? ` (${capabilities.role})` : ''}`
    case 'isolated-specialists':
      return 'Isolated specialists (mode C; host orchestrated)'
    default:
      return capabilities.configuration === 'configured'
        ? 'Standard (configured without role)'
        : 'Standard (unconfigured default)'
  }
}

function enforcementLabel(snapshot: AgentAccessSnapshot): string {
  switch (snapshot.capabilities.enforcement) {
    case 'guidance-only':
      return 'Guidance only — prompts and stage handoffs never change tools or permissions'
    case 'role-enforced':
      return 'Role enforced at helper dispatch and compact reference; existing grants, locks and project consent still apply'
    case 'host-orchestrated':
      return 'Host orchestrated — fresh role-configured contexts enforce the role matrix and bounded review loops'
    default:
      return 'None — ordinary scene grants, revision checks and validation only'
  }
}

function reviewLabel(snapshot: AgentAccessSnapshot): string {
  if (snapshot.capabilities.reviewAvailable) {
    return snapshot.capabilities.mode === 'isolated-specialists'
      ? 'Available through fresh independent read-only reviewer contexts'
      : 'Available (specialist_review independent read-only reviewer)'
  }
  return 'Unavailable in a standard session (opt in with a trusted specialist config)'
}

function writerOwnershipLabel(snapshot: AgentAccessSnapshot): string {
  switch (snapshot.capabilities.writerOwnership) {
    case 'one-delegated-writer':
      return 'One delegated writer lease for this authoring role; other sessions stay pinned read-only readers'
    case 'no-authoring-writer':
      return snapshot.capabilities.readOnly
        ? 'Read-only reviewer — never claims write ownership'
        : 'No authoring writer role — never claims the delegated write lease'
    case 'host-coordinated-one-writer':
      return 'One delegated writer at a time coordinated by the host across fresh specialist contexts'
    default:
      return 'Single ordinary native scene grant (no delegated role writer)'
  }
}

function absentRolesExplanation(snapshot: AgentAccessSnapshot): string {
  const capabilities = snapshot.capabilities
  if (capabilities.mode === 'isolated-specialists') {
    return 'No single-session role is active here; each host-orchestrated fresh role context is limited to its configured role.'
  }
  if (capabilities.absentRoles.length === 0) {
    return 'All specialist roles are represented by host-orchestrated fresh contexts.'
  }
  const absent = capabilities.absentRoles.join(', ')
  if (capabilities.mode === 'role-filtered' && capabilities.role !== undefined) {
    return `Active role: ${capabilities.role}. Other role contexts are absent from this single session: ${absent}.`
  }
  if (capabilities.mode === 'staged-single-context') {
    return `Guided single-context keeps one ordinary catalog; role-filtered contexts are absent: ${absent}.`
  }
  return `This standard session advertises no specialist role tools or enforcement; absent roles: ${absent}.`
}

function startupGuidanceIntro(
  snapshot: AgentAccessSnapshot,
  hasSpecialistFlag: boolean,
): string {
  const capabilities = snapshot.capabilities
  const example = `the selected ${snapshot.selectedProfile} catalog example (${startupFlagDescription(snapshot.selectedProfile)})`
  if (hasSpecialistFlag) {
    return `The copied configuration above uses ${example} and preserves the existing specialist configuration flags; the configured helper capabilities shown above stay independent of the selected catalog.`
  }
  if (capabilities.configuration !== 'unconfigured') {
    return `The copied configuration above uses ${example} without embedding a trusted specialist config; the configured helper capabilities shown above stay independent of the selected catalog.`
  }
  if (snapshot.selectedProfile === 'compact') {
    return `The copied configuration above is the unconfigured compact catalog example (${startupFlagDescription('compact')}): it advertises no specialist role tools, independent review or delegated writer ownership.`
  }
  return 'The copied configuration above is the unconfigured full default: it advertises no specialist role tools, independent review or delegated writer ownership.'
}

function HelperCapabilities({ snapshot }: { snapshot: AgentAccessSnapshot }) {
  const capabilities = snapshot.capabilities
  const hasSpecialistFlag =
    snapshot.setup.status === 'ready' &&
    snapshot.setup.command.args.some(
      (arg) =>
        arg === '--specialist-config' || arg.startsWith('--specialist-config='),
    )
  const launchBlocked =
    capabilities.configuration === 'invalid' ||
    capabilities.requiresHostOrchestration ||
    !capabilities.singleSessionLaunchable
  return (
    <div
      className="agent-access-capabilities"
      data-agent-access-capabilities=""
      data-capability-profile={capabilities.catalogProfile}
      data-capability-role={capabilities.role ?? ''}
      data-capability-mode={capabilities.mode}
      data-capability-configuration={capabilities.configuration}
      data-capability-enforcement={capabilities.enforcement}
      data-capability-review={String(capabilities.reviewAvailable)}
      data-capability-writer={capabilities.writerOwnership}
      data-capability-host-orchestration={String(capabilities.requiresHostOrchestration)}
      data-capability-launchable={String(capabilities.singleSessionLaunchable)}
      data-capability-catalog-fingerprint={capabilities.catalogFingerprint ?? ''}
    >
      <h4>Current helper capabilities</h4>
      <p className="panel-hint" data-agent-access-profile="">
        Profile: <strong>{profileLabel(snapshot)}</strong>
      </p>
      {capabilities.catalogFingerprint !== undefined && (
        <p className="panel-hint" data-agent-access-catalog-fingerprint="">
          Diagnostic catalog identity: <code>catalogProfile={capabilities.catalogProfile}, catalogFingerprint={capabilities.catalogFingerprint}</code>
        </p>
      )}
      <p className="panel-hint" data-agent-access-mode="">
        Configured mode: <strong>{modeLabel(snapshot)}</strong>
      </p>
      <p className="panel-hint" data-agent-access-enforcement="">
        Enforcement: {enforcementLabel(snapshot)}
      </p>
      <p className="panel-hint" data-agent-access-review="">
        Review availability: {reviewLabel(snapshot)}
      </p>
      <p className="panel-hint" data-agent-access-writer-ownership="">
        Writer ownership: {writerOwnershipLabel(snapshot)}
      </p>
      {capabilities.configuration === 'invalid' && (
        <p
          className="panel-status panel-status--error"
          role="alert"
          data-agent-access-config-error=""
        >
          {capabilities.configError
            ? `${capabilities.configError.code}: ${capabilities.configError.message}`
            : 'The trusted specialist configuration is invalid; the helper fails closed before launch.'}{' '}
          No session launches and no configuration file is written.
        </p>
      )}
      <p className="panel-hint" data-agent-access-advertised-tools="">
        Advertised tools ({capabilities.advertisedTools.length}):{' '}
        <code>
          {capabilities.advertisedTools.length > 0
            ? capabilities.advertisedTools.join(', ')
            : 'none — no single session is launched'}
        </code>
      </p>
      <p className="panel-hint" data-agent-access-absent-roles="">
        {absentRolesExplanation(snapshot)}
      </p>
      <details className="agent-access-capability-matrix" data-agent-access-capability-matrix="">
        <summary>Capability matrix by role</summary>
        <ul>
          {capabilities.capabilityMatrix.map((row) => (
            <li
              key={row.role}
              data-agent-access-role={row.role}
              data-role-read-only={String(row.readOnly)}
              data-role-authoring={String(row.authoring)}
              data-role-export-authorized={String(row.exportAuthorized)}
            >
              <strong>{row.role}</strong>
              {row.readOnly
                ? ' · read-only'
                : row.authoring
                  ? ' · authoring'
                  : ' · coordinating'}{' '}
              · {row.allowedTools.length} tools · {row.allowedCommandCount}{' '}
              commands
              {row.exportAuthorized ? ' · trusted-host authorized export' : ' · no export'}.
              Tools: <code>{row.allowedTools.join(', ')}</code>. {row.roleGuidance}
            </li>
          ))}
        </ul>
      </details>
      <details className="agent-access-startup-guidance" data-agent-access-startup-guidance="">
        <summary>Startup instructions for supported opt-in modes</summary>
        <p className="panel-hint" data-agent-access-startup-guidance-intro="">
          {startupGuidanceIntro(snapshot, hasSpecialistFlag)} Unconfigured full
          and compact catalogs, their wire bytes and instructions stay
          unchanged.
        </p>
        <section data-agent-access-guided-startup="">
          <h5>Guided single-context (mode B)</h5>
          <p className="panel-hint">
            Create one trusted local version 1 specialist config containing a
            brief and no top-level role, then add{' '}
            <code>--specialist-config &lt;path&gt;</code> to the helper argv (or
            set <code>MODLER_SPECIALIST_CONFIG=&lt;path&gt;</code>). The helper
            keeps the ordinary full or compact catalog plus four specialist
            tools; stage prompts and handoffs are guidance only and never
            change permissions, approvals or tool access.
          </p>
        </section>
        <section data-agent-access-role-startup="">
          <h5>Restricted role-filtered specialist</h5>
          <p className="panel-hint">
            Add one explicit top-level <code>&quot;role&quot;</code> (director,
            blockout, geometry, surface, animation, cinematographer or reviewer) to the same
            trusted config and pass <code>--specialist-config &lt;path&gt;</code>.
            Add <code>--profile compact</code> to narrow discovery; the helper
            enforces the role capability matrix at dispatch and in compact
            reference results. Authoring roles claim one delegated writer
            lease, reviewer is read-only, only director export is
            trusted-host authorized, and existing grants, locks, revision
            checks and project consent stay authoritative.
          </p>
        </section>
        <section data-agent-access-isolated-explanation="">
          <h5>Isolated specialists (mode C): host orchestration required</h5>
          <p className="panel-hint">
            Isolated specialists are not a single MCP configuration or single
            session launch. An orchestrating host must start fresh
            role-configured contexts (one compact or full helper with an
            explicit-role trusted config per stage, a fresh independent
            read-only reviewer per checkpoint, bounded review loops/budgets and
            one delegated writer at the project boundary). Do not start a
            single session with an isolated config; Modler rejects that launch
            safely instead of forwarding it. {launchBlocked ? 'This app does not write specialist config files or embed private session data or unrestricted host tools.' : ''}
          </p>
        </section>
      </details>
    </div>
  )
}

/** Pure view so tests can inject an exact controller snapshot. */
export function AgentAccessPanelView({
  snapshot,
  onDisconnect,
  onCopy,
  onSelectProfile = () => {},
  onRefresh = () => {},
}: AgentAccessPanelViewProps) {
  const { scene } = snapshot
  const grant = scene.activeGrant
  const startupIdentity = catalogIdentityFor(
    snapshot.selectedProfile,
    snapshot.capabilities.catalogIdentities,
  )
  const roleConfigured =
    snapshot.capabilities.roleConfigured ||
    snapshot.capabilities.mode === 'role-filtered' ||
    snapshot.capabilities.mode === 'staged-single-context'
  const hasSpecialistFlag =
    snapshot.setup.status === 'ready' &&
    snapshot.setup.command.args.some(
      (arg) =>
        arg === '--specialist-config' || arg.startsWith('--specialist-config='),
    )

  return (
    <section
      className="panel-section agent-access-panel"
      aria-labelledby="agent-access-heading"
      data-agent-access-status={grant !== null ? 'connected' : 'disconnected'}
    >
      <div className="panel-section-heading">
        <h3 id="agent-access-heading">Project access</h3>
        <span className="tool-readout">{statusLabel(snapshot)}</span>
      </div>

      {scene.error !== null && (
        <p
          className="panel-status panel-status--error"
          role="alert"
          data-agent-access-error="scene"
        >
          {scene.error}
        </p>
      )}

      {snapshot.error !== null && (
        <p
          className="panel-status panel-status--error"
          role="alert"
          data-agent-access-error="action"
        >
          {snapshot.error}
        </p>
      )}

      {grant !== null && (
        <article
          className="agent-access-grant"
          data-agent-access-grant=""
          data-grant-id={grant.grantId}
          aria-label="Connected MCP session"
        >
          <p>
            <strong>{grant.clientName || 'Unknown client'}</strong> is connected
            to <strong>{scene.projectName || 'this project'}</strong> in this
            window.
          </p>
          <p className="panel-hint">
            Session {shortId(grant.grantId)} · generation{' '}
            {grant.projectGeneration}
          </p>
          <button
            type="button"
            data-agent-access-disconnect=""
            disabled={snapshot.disconnecting}
            onClick={() => onDisconnect(grant.grantId)}
          >
            Disconnect
          </button>
          {snapshot.disconnecting && (
            <p className="panel-hint" role="status" aria-live="polite">
              Disconnecting this session…
            </p>
          )}
        </article>
      )}

      <div className="agent-access-setup" data-agent-access-setup="">
        <div className="agent-access-setup-bar">
          <span className="agent-access-setup-title">
            <span className="agent-access-setup-label">
              External agent setup
            </span>
            <span className="agent-access-setup-project" data-agent-access-project="">
              Project: {scene.projectName || 'this project'}
            </span>
          </span>
          <span className="agent-access-setup-actions">
            <button
              type="button"
              data-agent-access-refresh=""
              disabled={snapshot.setup.status === 'loading'}
              onClick={onRefresh}
            >
              Refresh setup
            </button>
            {snapshot.setup.status === 'ready' && (
              <button type="button" data-agent-access-copy="" onClick={onCopy}>
                Copy setup
              </button>
            )}
          </span>
        </div>

        {snapshot.setup.status === 'ready' && (
          <div
            className="agent-access-catalog-selector"
            role="group"
            aria-label="External startup catalog example"
            data-agent-access-catalog-selector=""
          >
            <span className="panel-hint">Startup catalog example:</span>
            <button
              type="button"
              data-agent-access-profile-select="full"
              aria-pressed={snapshot.selectedProfile === 'full'}
              onClick={() => onSelectProfile('full')}
            >
              {startupProfileLabel('full')}
            </button>
            <button
              type="button"
              data-agent-access-profile-select="compact"
              aria-pressed={snapshot.selectedProfile === 'compact'}
              onClick={() => onSelectProfile('compact')}
            >
              {startupProfileLabel('compact')}
            </button>
            <p
              className="panel-hint"
              data-agent-access-startup-identity=""
              data-startup-profile={snapshot.selectedProfile}
              data-startup-tool-count={startupIdentity.baseToolCount}
              data-startup-catalog-fingerprint={startupIdentity.catalogFingerprint}
            >
              Selected example: <strong>{snapshot.selectedProfile}</strong> ({startupFlagDescription(snapshot.selectedProfile)}), {startupIdentity.baseToolCount} base tools, expected diagnostic identity{' '}
              <code>
                catalogProfile={snapshot.selectedProfile}, catalogFingerprint={startupIdentity.catalogFingerprint}
              </code>
              . Copy, configuration JSON and manual fields all use this exact argv.
            </p>
          </div>
        )}

        {snapshot.copied && (
          <p className="panel-hint" role="status" aria-live="polite">
            Setup copied to the clipboard.
          </p>
        )}

        {snapshot.setup.status === 'loading' && (
          <p className="panel-hint" role="status" aria-live="polite">
            Reading the bundled MCP helper…
          </p>
        )}

        {snapshot.setup.status === 'error' && (
          <p className="panel-status panel-status--error" role="alert">
            {snapshot.setup.message}
          </p>
        )}

        {snapshot.setup.status === 'unavailable' && (
          <p
            className="panel-status panel-status--error"
            role="alert"
            data-agent-access-unavailable=""
          >
            {recoveryMessage(snapshot.setup.command)}
          </p>
        )}

        {snapshot.setup.status === 'ready' && (
          <details
            className="agent-access-setup-details"
            data-agent-access-setup-details=""
          >
            <summary>Project access setup</summary>
            <p className="panel-hint">
              With this project open, call <code>inspect_scene</code> in OpenCode
              to connect.
            </p>
            <p className="panel-hint">
              Add this local MCP server in OpenCode v2.3.2. It uses the helper
              installed inside this app. The selected catalog example is{' '}
              <strong>{snapshot.selectedProfile}</strong>: full keeps the
              verified empty default argv (13 tools), while compact adds the
              explicit <code>--profile compact</code> argv (21 tools). Select
              the catalog independently of any opt-in host plugin; no host
              configuration file is written silently and existing specialist
              flags are preserved.
            </p>
            <details className="agent-access-config-details">
              <summary>Configuration JSON</summary>
              <pre
                className="agent-access-config"
                data-agent-access-config=""
                data-config-profile={snapshot.selectedProfile}
              >
                {serializeOpenCodeConfig(snapshot.setup.command)}
              </pre>
            </details>
            <details className="agent-access-manual">
              <summary>Manual setup fields</summary>
              <dl>
                {setupFields(snapshot.setup.command, startupIdentity).map(
                  (field) => (
                    <div key={field.label}>
                      <dt>{field.label}</dt>
                      <dd>
                        <code>{field.value}</code>
                      </dd>
                    </div>
                  ),
                )}
              </dl>
            </details>
            <p className="panel-hint" data-agent-access-diagnostic-guidance="">
              After editing the configuration, reload OpenCode and start a
              fresh session. Verify the running helper with{' '}
              <code>
                npm run mcp:verify -- --config opencode.json --catalog-profile{' '}
                {snapshot.selectedProfile}
              </code>
              . A reported <code>catalog-profile</code> or{' '}
              <code>catalog-fingerprint</code> mismatch means the running
              helper is stale or was launched with the other catalog profile:
              rebuild or restage the matching helper, reload the host and
              reconnect. Hosts may load MCP catalogs lazily or defer tool
              definitions until after connection; that host behavior is
              independent of this profile selection, and catalog byte savings
              are not promised when tools are loaded lazily.
            </p>
            {roleConfigured && (
              <p className="panel-hint" data-agent-access-role-config="">
                Role configuration:{' '}
                {snapshot.capabilities.roleConfigured &&
                snapshot.capabilities.role !== undefined
                  ? `trusted role ${snapshot.capabilities.role} is configured`
                  : snapshot.capabilities.mode === 'staged-single-context'
                    ? 'guided single-context configuration is present'
                    : 'specialist configuration is present'}
                ; role enforcement and the selected catalog profile stay
                independent.{' '}
                {hasSpecialistFlag
                  ? 'The copied startup argv preserves the existing specialist configuration flags.'
                  : 'Add your trusted local config with --specialist-config <path> (or MODLER_SPECIALIST_CONFIG) alongside the selected profile argv.'}{' '}
                Config paths and credentials are never shown here.
              </p>
            )}
            <p className="panel-hint">
              If you move the app, copy this setup again so OpenCode uses the
              new helper path.
            </p>
          </details>
        )}
      </div>

      <HelperCapabilities snapshot={snapshot} />
    </section>
  )
}

export interface AgentAccessPanelProps {
  client: SceneAccessClient
}

function useAgentAccessController(
  client: SceneAccessClient,
): [AgentAccessController, AgentAccessSnapshot] {
  const [controller] = useState<AgentAccessController>(() =>
    createAgentAccessController({ client }),
  )
  const snapshot = useSyncExternalStore(
    controller.subscribe,
    controller.getState,
    controller.getState,
  )
  return [controller, snapshot]
}

export default function AgentAccessPanel({
  client,
}: AgentAccessPanelProps) {
  const [controller, snapshot] = useAgentAccessController(client)
  const loadedRef = useRef(false)

  useEffect(() => {
    if (loadedRef.current) {
      return
    }
    loadedRef.current = true
    void controller.refreshSetup()
  }, [controller])

  return (
    <AgentAccessPanelView
      snapshot={snapshot}
      onDisconnect={(grantId) => {
        void controller.disconnect(grantId)
      }}
      onCopy={() => {
        void controller.copySetup()
      }}
      onSelectProfile={(profile) => {
        controller.selectProfile(profile)
      }}
      onRefresh={() => {
        void controller.refreshSetup()
      }}
    />
  )
}
