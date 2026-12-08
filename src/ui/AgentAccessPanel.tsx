/**
 * Project access controls for the packaged desktop app.
 *
 * Local clients connect to this window and project generation through the
 * Rust-backed scene client. The browser-only bridge panel
 * is mounted separately and never reaches this component.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  createAgentAccessController,
  serializeOpenCodeConfig,
  setupFields,
  shortId,
  type AgentAccessController,
  type AgentAccessSnapshot,
  type McpSetupUnavailable,
  type SceneAccessClient,
} from './agentAccess'

export interface AgentAccessPanelViewProps {
  snapshot: AgentAccessSnapshot
  onDisconnect: (grantId: string) => void
  onCopy: () => void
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

/** Pure view so tests can inject an exact controller snapshot. */
export function AgentAccessPanelView({
  snapshot,
  onDisconnect,
  onCopy,
}: AgentAccessPanelViewProps) {
  const { scene } = snapshot
  const grant = scene.activeGrant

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
          {snapshot.setup.status === 'ready' && (
            <button type="button" data-agent-access-copy="" onClick={onCopy}>
              Copy setup
            </button>
          )}
        </div>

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
              installed inside this app.
            </p>
            <details className="agent-access-config-details">
              <summary>Configuration JSON</summary>
              <pre
                className="agent-access-config"
                data-agent-access-config=""
              >
                {serializeOpenCodeConfig(snapshot.setup.command)}
              </pre>
            </details>
            <details className="agent-access-manual">
              <summary>Manual setup fields</summary>
              <dl>
                {setupFields(snapshot.setup.command).map((field) => (
                  <div key={field.label}>
                    <dt>{field.label}</dt>
                    <dd>
                      <code>{field.value}</code>
                    </dd>
                  </div>
                ))}
              </dl>
            </details>
            <p className="panel-hint">
              If you move the app, copy this setup again so OpenCode uses the
              new helper path.
            </p>
          </details>
        )}
      </div>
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
    />
  )
}
