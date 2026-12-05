/**
 * Small agent-bridge panel: connection state, one-time pairing code and the
 * explicit revoke/disconnect controls. No companion running means this panel
 * stays offline and the browser-console API remains available.
 */

import { useEffect, useState } from 'react'
import type { LiveEditorApi } from '../scripting/liveEditorApi'
import {
  createBridgeClient,
  type BridgeClient,
  type BridgeClientState,
} from '../scripting/bridgeClient'

interface BridgePanelProps {
  api: LiveEditorApi
}

function statusLabel(state: BridgeClientState): string {
  if (state.status === 'connecting') {
    return 'Connecting'
  }
  if (state.status === 'connected') {
    return state.client === null ? 'Connected · waiting' : 'Agent paired'
  }
  return 'Offline'
}

export default function BridgePanel({ api }: BridgePanelProps) {
  const [client] = useState<BridgeClient>(() => createBridgeClient({ api }))
  const [state, setState] = useState<BridgeClientState>(() =>
    client.getState(),
  )
  const [endpoint, setEndpoint] = useState(() => client.getState().endpoint)
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    setState(client.getState())
    return client.subscribe(setState)
  }, [client])

  useEffect(() => () => client.disconnect(), [client])

  useEffect(() => {
    setCopied(false)
  }, [state.pairingCode])

  const busy = state.status !== 'disconnected'

  const connect = (): void => {
    client.connect(endpoint)
  }

  const copyCode = (): void => {
    if (state.pairingCode === null) {
      return
    }
    void navigator.clipboard
      ?.writeText(state.pairingCode)
      .then(() => setCopied(true))
      .catch(() => setCopied(false))
  }

  return (
    <div className="panel-section bridge-panel" data-bridge-status={state.status}>
      <div className="panel-section-heading">
        <h3>Agent bridge</h3>
        <span className="tool-readout">{statusLabel(state)}</span>
      </div>

      <label className="bridge-endpoint">
        <span>Loopback URL</span>
        <input
          type="text"
          value={endpoint}
          spellCheck={false}
          disabled={busy}
          onChange={(event) => setEndpoint(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'Enter' && !busy) {
              connect()
            }
          }}
        />
      </label>

      <div className="parts-actions" role="group" aria-label="Agent bridge actions">
        {state.status === 'disconnected' ? (
          <button type="button" onClick={connect}>
            Connect
          </button>
        ) : (
          <button type="button" onClick={() => client.disconnect()}>
            Disconnect
          </button>
        )}
        {state.status === 'connected' && state.client === null && (
          <button type="button" onClick={() => client.requestPairingCode()}>
            New code
          </button>
        )}
        {state.client !== null && (
          <button type="button" onClick={() => client.revokeClient()}>
            Revoke client
          </button>
        )}
      </div>

      {state.status === 'connected' && state.client === null && (
        <div className="bridge-pairing">
          {state.pairingCode === null ? (
            <p className="panel-hint">
              Pairing code expired. Generate a new one to pair a CLI.
            </p>
          ) : (
            <>
              <p className="panel-hint">
                Pairing code · single-use · expires after 2 minutes
              </p>
              <div className="bridge-code-row">
                <code data-bridge-pairing-code="">{state.pairingCode}</code>
                <button type="button" onClick={copyCode}>
                  {copied ? 'Copied' : 'Copy'}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {state.client !== null && (
        <p className="panel-status" role="status" aria-live="polite">
          {state.client.name} connected · only this tab receives requests
        </p>
      )}

      {state.error !== null && (
        <p
          className="panel-status panel-status--error"
          role="alert"
          data-bridge-error=""
        >
          {state.error}
        </p>
      )}

      <p className="panel-hint">
        No companion? Use window.lowpolyEditorApi in the browser console.
      </p>
    </div>
  )
}
