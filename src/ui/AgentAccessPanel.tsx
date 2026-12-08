/**
 * Project access controls for the packaged desktop app.
 *
 * Approval is explicit, scoped to this window and project generation, and is
 * routed through the Rust-backed scene client. The browser-only bridge panel
 * is mounted separately and never reaches this component.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import {
  createAgentAccessController,
  serializeOpenCodeConfig,
  setupFields,
  shortId,
  visiblePending,
  type AgentAccessController,
  type AgentAccessSnapshot,
  type McpSetupUnavailable,
  type SceneAccessClient,
} from './agentAccess'

export interface AgentAccessPanelViewProps {
  snapshot: AgentAccessSnapshot
  onAllow: (attachmentId: string) => void
  onDeny: (attachmentId: string) => void
  onDisconnect: (grantId: string) => void
  onCopy: () => void
}

function statusLabel(snapshot: AgentAccessSnapshot): string {
  const pending = visiblePending(snapshot.scene.pending, snapshot.now)
  if (snapshot.scene.activeGrant !== null) {
    return 'Connected'
  }
  if (pending.length > 0) {
    return 'Waiting for approval'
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

function secondsLeft(expiresAt: number, now: number): number {
  return Math.max(0, Math.ceil((expiresAt - now) / 1000))
}

/** Pure view so tests can inject an exact controller snapshot. */
export function AgentAccessPanelView({
  snapshot,
  onAllow,
  onDeny,
  onDisconnect,
  onCopy,
}: AgentAccessPanelViewProps) {
  const { scene } = snapshot
  const pending = visiblePending(scene.pending, snapshot.now)
  const grant = scene.activeGrant

  return (
    <section
      className="panel-section agent-access-panel"
      aria-labelledby="agent-access-heading"
      data-agent-access-status={
        grant !== null ? 'connected' : pending.length > 0 ? 'pending' : 'disconnected'
      }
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

      {pending.length > 0 && (
        <div className="agent-access-pending-list" aria-label="Pending access requests">
          <p className="panel-hint">
            Approve access in this open project window. Nothing is exposed until
            you choose Allow.
          </p>
          {pending.map((attachment) => {
            const deciding = snapshot.deciding.includes(attachment.attachmentId)
            const short = shortId(attachment.attachmentId)
            const registration =
              scene.registrationId === null ? 'none' : shortId(scene.registrationId)
            return (
              <article
                key={attachment.attachmentId}
                className="agent-access-pending"
                data-agent-access-pending=""
                data-attachment-id={attachment.attachmentId}
                aria-label={`Access request ${short}`}
              >
                <p>
                  <strong>{attachment.clientName || 'Unknown client'}</strong>{' '}
                  requests access to{' '}
                  <strong>{scene.projectName || 'this project'}</strong> in this
                  window.
                </p>
                <p className="panel-hint">
                  Request {short} · generation {scene.projectGeneration} · window{' '}
                  {registration} · expires in{' '}
                  {secondsLeft(attachment.expiresAt, snapshot.now)}s
                </p>
                <div
                  className="agent-access-actions"
                  role="group"
                  aria-label={`Decide request ${short}`}
                  aria-busy={deciding}
                >
                  <button
                    type="button"
                    data-agent-access-allow=""
                    disabled={deciding}
                    onClick={() => onAllow(attachment.attachmentId)}
                  >
                    Allow
                  </button>
                  <button
                    type="button"
                    data-agent-access-deny=""
                    disabled={deciding}
                    onClick={() => onDeny(attachment.attachmentId)}
                  >
                    Deny
                  </button>
                </div>
                {deciding && (
                  <p className="panel-hint" role="status" aria-live="polite">
                    Finishing this decision…
                  </p>
                )}
              </article>
            )
          })}
        </div>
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
              Open OpenCode and try the <code>inspect_scene</code> tool. The
              first call waits here for approval.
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
              new helper path. After approval, run <code>inspect_scene</code>{' '}
              again in OpenCode.
            </p>
          </details>
        )}
      </div>
    </section>
  )
}

export interface AgentAccessPanelProps {
  client: SceneAccessClient
  /** Reports whether an external client is waiting for approval. */
  onAttentionChange?: (pending: boolean) => void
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
  onAttentionChange,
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

  const pending = visiblePending(snapshot.scene.pending, snapshot.now)
  const accessPending = pending.length > 0

  useEffect(() => {
    onAttentionChange?.(accessPending)
  }, [onAttentionChange, accessPending])

  useEffect(
    () => () => {
      onAttentionChange?.(false)
    },
    [onAttentionChange],
  )

  useEffect(() => {
    controller.setNow(Date.now())
    if (pending.length === 0) {
      return
    }
    const handle = window.setInterval(() => {
      controller.setNow(Date.now())
    }, 1_000)
    return () => window.clearInterval(handle)
  }, [controller, pending.length])

  return (
    <AgentAccessPanelView
      snapshot={snapshot}
      onAllow={(attachmentId) => {
        void controller.approve(attachmentId)
      }}
      onDeny={(attachmentId) => {
        void controller.deny(attachmentId)
      }}
      onDisconnect={(grantId) => {
        void controller.disconnect(grantId)
      }}
      onCopy={() => {
        void controller.copySetup()
      }}
    />
  )
}
