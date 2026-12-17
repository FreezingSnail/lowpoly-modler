/**
 * In-editor panel for local ACP sessions hosted by the Tauri core.
 *
 * The panel is display-only over the `.1` host contract. It never launches a
 * process or invents permissions; Rust owns the child, turn and pending
 * permission. Standalone MCP access remains in AgentAccessPanel.
 */

import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { DesktopSceneClientState } from '../scripting/desktopSceneClient'
import {
  createDesktopAcpService,
  createDesktopAcpSession,
  type AcpPanelStatus,
  type DesktopAcpService,
  type DesktopAcpSession,
  type DesktopAcpState,
} from '../scripting/desktopAcpClient'
import AgentTranscriptMessage from './AgentTranscriptMessage'

export interface SceneBindingSource {
  getState(): DesktopSceneClientState
  subscribe(listener: (state: DesktopSceneClientState) => void): () => void
}

export interface AgentSessionPanelViewProps {
  snapshot: DesktopAcpState
  projectName: string
  onConfigure: () => void
  onStart: () => void
  onPrompt: (text: string) => void
  onCancel: () => void
  onStop: () => void
  onPermission: (optionId: string | null) => void
  onSelectModel: (configId: string, value: string) => void
  onSelectProfile: (profileId: string) => void
  onConsent: (consent: boolean) => void
}

export function shouldStickToBottom(metrics: {
  scrollTop: number
  scrollHeight: number
  clientHeight: number
}): boolean {
  return metrics.scrollHeight - metrics.scrollTop - metrics.clientHeight <= 24
}

function statusText(snapshot: DesktopAcpState): string {
  const status: AcpPanelStatus = snapshot.status
  switch (status) {
    case 'idle':
      return snapshot.session === null ? 'Idle' : 'Ready'
    case 'starting':
      return 'Starting'
    case 'ready':
      return 'Ready'
    case 'prompting':
      return 'Prompting'
    case 'cancelling':
      return 'Cancelling'
    case 'stopped':
      return 'Stopped'
    case 'failed':
      return 'Failed'
  }
}

function selectedProfile(snapshot: DesktopAcpState) {
  return (
    snapshot.profiles.find(
      (profile) => profile.id === snapshot.selectedProfileId,
    ) ??
    snapshot.profiles.find((profile) => profile.available) ??
    snapshot.profiles[0] ??
    null
  )
}

function recoveryMessage(problem: string | undefined): string {
  const detail = problem === undefined ? '' : ` ${problem}`
  return `The harness executable was not found or is not executable. Choose its installed absolute path to recover.${detail}`
}

function specialistModeLabel(mode: string): string {
  switch (mode) {
    case 'staged-single-context':
      return 'Guided single-context'
    case 'role-filtered':
      return 'Role-filtered specialist'
    case 'isolated-specialists':
      return 'Isolated specialists (host orchestrated)'
    default:
      return mode
  }
}

function SpecialistStatus({
  snapshot,
}: {
  snapshot: DesktopAcpState
}) {
  const specialist = snapshot.specialist
  if (specialist === null) {
    return null
  }
  return (
    <section
      className="agent-session-specialist"
      data-agent-session-specialist=""
      data-specialist-mode={specialist.mode}
      data-specialist-role={specialist.role ?? ''}
      data-specialist-role-configured={String(specialist.roleConfigured)}
      data-specialist-active-role={specialist.activeRole ?? ''}
      data-specialist-stage={specialist.stage ?? ''}
      data-specialist-revision={
        specialist.revision === undefined ? '' : String(specialist.revision)
      }
      data-specialist-cancelled={String(specialist.cancelled)}
      data-specialist-resume-available={String(specialist.resumeAvailable)}
      aria-label="Specialist workflow status"
    >
      <p className="panel-hint">
        Workflow: <strong>{specialistModeLabel(specialist.mode)}</strong>
        {specialist.roleConfigured && specialist.role !== undefined
          ? ` · Role: ${specialist.role}`
          : specialist.activeRole !== undefined
            ? ` · Active role: ${specialist.activeRole}`
            : ''}
        {specialist.stage !== undefined ? ` · Stage: ${specialist.stage}` : ''}
        {specialist.revision !== undefined
          ? ` · Revision: ${specialist.revision}`
          : ''}
      </p>
      {specialist.cancelled && (
        <p
          className="panel-status"
          role="status"
          aria-live="polite"
          data-agent-session-specialist-cancelled=""
        >
          Turn cancelled.
          {specialist.resumeAvailable
            ? ' Send a new prompt to resume from a fresh summary.'
            : ''}
        </p>
      )}
      {specialist.findings.length > 0 && (
        <ul
          className="agent-session-findings"
          aria-label="Review findings"
          data-agent-session-findings=""
        >
          {specialist.findings.map((finding, index) => (
            <li
              key={`${finding.code}-${index}`}
              data-agent-session-finding=""
              data-finding-code={finding.code}
              data-finding-severity={finding.severity}
              data-finding-owner-role={finding.ownerRole ?? ''}
            >
              <span>
                {finding.code} ({finding.severity})
              </span>
              {finding.ownerRole !== undefined && (
                <span> → {finding.ownerRole}</span>
              )}
              {finding.affectedIds.length > 0 && (
                <span> [{finding.affectedIds.join(', ')}]</span>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}

function PermissionCard({
  snapshot,
  onPermission,
}: {
  snapshot: DesktopAcpState
  onPermission: (optionId: string | null) => void
}) {
  const pending = snapshot.pendingPermission
  if (pending === null) {
    return null
  }
  const submitting = snapshot.permissionSubmitting
  return (
    <article
      className="agent-session-permission"
      data-agent-session-permission=""
      data-permission-id={pending.permissionId}
      data-tool-call-id={pending.toolCallId}
      aria-label={`Permission requested for ${pending.title}`}
    >
      <p>
        <strong>{pending.title}</strong> requests permission. Choose exactly one
        option.
      </p>
      <div
        className="agent-session-actions"
        role="group"
        aria-label={`Permission options for ${pending.title}`}
        aria-busy={submitting}
      >
        {pending.options.map((option) => (
          <button
            key={option.optionId}
            type="button"
            data-agent-session-option
            data-agent-session-option-id={option.optionId}
            disabled={submitting}
            onClick={() => onPermission(option.optionId)}
          >
            {option.name}
          </button>
        ))}
        <button
          type="button"
          data-agent-session-permission-cancel=""
          disabled={submitting}
          onClick={() => onPermission(null)}
        >
          Cancel permission
        </button>
      </div>
    </article>
  )
}

/** Pure view so tests can render every state without a Tauri runtime. */
export function AgentSessionPanelView({
  snapshot,
  projectName,
  onConfigure,
  onStart,
  onPrompt,
  onCancel,
  onStop,
  onPermission,
  onSelectProfile,
  onSelectModel,
  onConsent,
}: AgentSessionPanelViewProps) {
  const [draft, setDraft] = useState('')
  const transcriptRef = useRef<HTMLDivElement | null>(null)
  const stickRef = useRef(true)
  const profile = selectedProfile(snapshot)
  const session = snapshot.session
  const model = snapshot.configOptions?.find((option) => (option.category === 'model' || (!option.category && option.id === 'model')) && option.type === 'select')
  const canStart =
    snapshot.binding !== null &&
    profile !== null &&
    profile.available &&
    snapshot.consent &&
    snapshot.status !== 'starting' &&
    snapshot.status !== 'prompting' &&
    snapshot.status !== 'cancelling'
  const canPrompt = snapshot.status === 'ready' && session !== null && !snapshot.configSubmitting
  const canCancel = snapshot.status === 'prompting' && snapshot.turnId !== null
  const canStop =
    session !== null &&
    snapshot.status !== 'stopped' &&
    snapshot.status !== 'failed'

  useEffect(() => {
    const element = transcriptRef.current
    if (element === null) {
      return
    }
    if (stickRef.current) {
      element.scrollTop = element.scrollHeight
    }
  }, [snapshot.transcript, snapshot.tools])

  function handleTranscriptScroll(): void {
    const element = transcriptRef.current
    if (element === null) {
      return
    }
    stickRef.current = shouldStickToBottom({
      scrollTop: element.scrollTop,
      scrollHeight: element.scrollHeight,
      clientHeight: element.clientHeight,
    })
  }

  function submitPrompt(): void {
    if (!canPrompt) {
      return
    }
    const text = draft.trim()
    if (text.length === 0) {
      return
    }
    setDraft('')
    onPrompt(text)
  }

  return (
    <section
      className="panel-section agent-session-panel"
      aria-labelledby="agent-session-heading"
      data-agent-session-panel=""
      data-agent-session-status={snapshot.status}
    >
      <div className="panel-section-heading">
        <h3 id="agent-session-heading">Agent session</h3>
        <span
          className="tool-readout"
          role="status"
          aria-live="polite"
          data-agent-session-readout=""
        >
          {statusText(snapshot)}
        </span>
      </div>

      {session !== null && model && (
        <label
          className="agent-session-profile-label agent-session-model"
          data-agent-session-model=""
        >
          Model
          <select
            aria-label="Model"
            value={model.currentValue}
            disabled={snapshot.status !== 'ready' || snapshot.configSubmitting}
            onChange={(event) => onSelectModel(model.id, event.target.value)}
          >
            {model.options.map((option) =>
              'options' in option ? (
                <optgroup key={option.name} label={option.name}>
                  {option.options.map((item) => (
                    <option key={item.value} value={item.value}>
                      {item.name}
                    </option>
                  ))}
                </optgroup>
              ) : (
                <option key={option.value} value={option.value}>
                  {option.name}
                </option>
              ),
            )}
          </select>
        </label>
      )}

      <div className="agent-session-controls" data-agent-session-controls="">
      {snapshot.error !== null && (
        <p
          className="panel-status panel-status--error"
          role="alert"
          data-agent-session-error=""
        >
          {snapshot.error}
        </p>
      )}

      {snapshot.profilesLoading && (
        <p className="panel-hint" role="status" aria-live="polite">
          Reading local agent profiles…
        </p>
      )}

      <div className="agent-session-profile">
        {profile === null ? (
          <p className="panel-hint">No local agent harness is configured.</p>
        ) : (
          <>
            <label className="agent-session-profile-label">
              Harness
              <select
                value={profile.id}
                data-agent-session-profile=""
                aria-label="Local agent harness"
                disabled={snapshot.status === 'prompting' || snapshot.status === 'starting'}
                onChange={(event) => {
                  onSelectProfile(event.target.value)
                }}
              >
                {snapshot.profiles.map((candidate) => (
                  <option key={candidate.id} value={candidate.id}>
                    {candidate.displayName}
                    {candidate.available ? '' : ' (unavailable)'}
                  </option>
                ))}
              </select>
            </label>
            <p
              className="panel-hint agent-session-profile-path"
              data-agent-session-profile-path=""
              title={`${profile.displayName}: ${profile.executable || '(not selected)'}`}
            >
              {profile.displayName}: <code>{profile.executable || '(not selected)'}</code>
            </p>
            {!profile.available && (
              <p
                className="panel-status panel-status--error"
                role="alert"
                data-agent-session-missing=""
              >
                {recoveryMessage(profile.problem)}
              </p>
            )}
          </>
        )}
        <label className="agent-session-consent">
          <input
            type="checkbox"
            data-agent-session-consent=""
            checked={snapshot.consent}
            disabled={
              snapshot.status === 'starting' ||
              snapshot.status === 'prompting' ||
              snapshot.status === 'cancelling'
            }
            onChange={(event) => onConsent(event.target.checked)}
          />
          Allow {profile?.displayName ?? 'this agent'} to inspect and edit{' '}
          {projectName || 'the open project'}
        </label>
        <div className="agent-session-actions">
          <button
            type="button"
            data-agent-session-configure=""
            disabled={profile === null}
            onClick={onConfigure}
          >
            Choose executable
          </button>
          <button
            type="button"
            data-agent-session-start=""
            disabled={!canStart}
            onClick={onStart}
          >
            {snapshot.status === 'stopped' || snapshot.status === 'failed'
              ? 'Restart session'
              : 'Start session'}
          </button>
          {snapshot.status === 'starting' && session === null && (
            <button type="button" data-agent-session-stop="" onClick={onStop}>
              Stop launch
            </button>
          )}
        </div>
      </div>

      <SpecialistStatus snapshot={snapshot} />

      <details className="agent-session-details" data-agent-session-details="">
        <summary>Session details</summary>
        <p className="panel-hint">
          This session receives the same bundled <code>inspect_scene</code> and{' '}
          <code>apply_edits</code> tools as the standalone MCP host. Its ticket
          is delivered only through the MCP child environment.
        </p>
        {session !== null && (
          <p className="panel-hint" data-agent-session-workspace="">
            Session workspace: <code>{session.workspace}</code>
          </p>
        )}
      </details>
      </div>

      {(session !== null ||
        snapshot.transcript.length > 0 ||
        snapshot.tools.length > 0) && (
        <div
          className="agent-session-transcript"
          role="log"
          aria-label="Agent transcript"
          aria-live="polite"
          data-agent-session-transcript=""
          tabIndex={0}
          ref={transcriptRef}
          onScroll={handleTranscriptScroll}
        >
          {snapshot.transcript.length === 0 && snapshot.tools.length === 0 && (
            <p className="agent-session-empty">
              No messages yet. Send a prompt when the session is ready.
            </p>
          )}
          {snapshot.transcript.map((entry) => (
            <AgentTranscriptMessage key={entry.id} entry={entry} />
          ))}
          {snapshot.tools.length > 0 && (
            <ul className="agent-session-tools" aria-label="Tool status">
              {snapshot.tools.map((tool) => (
                <li
                  key={tool.toolCallId}
                  data-agent-session-tool=""
                  data-tool-call-id={tool.toolCallId}
                  data-tool-status={tool.status ?? 'unknown'}
                >
                  <span>{tool.title || tool.toolCallId}</span>
                  <span className="tool-readout">{tool.status ?? 'unknown'}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <PermissionCard snapshot={snapshot} onPermission={onPermission} />

      {session !== null && (
        <form
          className="agent-session-composer"
          onSubmit={(event) => {
            event.preventDefault()
            submitPrompt()
          }}
        >
          <label htmlFor="agent-session-prompt">Prompt</label>
          <textarea
            id="agent-session-prompt"
            data-agent-session-input=""
            aria-label="Prompt"
            rows={2}
            value={draft}
            disabled={!canPrompt}
            placeholder={canPrompt ? 'Ask the local agent…' : 'Waiting for the session…'}
            onChange={(event) => setDraft(event.target.value)}
            onKeyDown={(event) => {
              // Keep Modler global shortcuts (undo, Escape) out of typing.
              event.stopPropagation()
              if (
                event.key === 'Enter' &&
                !event.shiftKey &&
                !event.nativeEvent.isComposing
              ) {
                event.preventDefault()
                submitPrompt()
              }
            }}
          />
          <div className="agent-session-actions">
            <button
              type="submit"
              data-agent-session-send=""
              disabled={!canPrompt || draft.trim().length === 0}
            >
              Send prompt
            </button>
            {snapshot.status === 'prompting' && (
              <button
                type="button"
                data-agent-session-cancel=""
                disabled={!canCancel}
                onClick={onCancel}
              >
                Cancel turn
              </button>
            )}
            {canStop && (
              <button
                type="button"
                data-agent-session-stop=""
                onClick={onStop}
              >
                Stop session
              </button>
            )}
          </div>
        </form>
      )}

      {session === null && canStop === false && snapshot.status === 'stopped' && (
        <p className="panel-hint" role="status" aria-live="polite">
          The child session ended. Restart to launch a fresh harness process.
        </p>
      )}
    </section>
  )
}

function useSceneBindingState(scene: SceneBindingSource): DesktopSceneClientState {
  const [state, setState] = useState<DesktopSceneClientState>(() => scene.getState())
  useEffect(() => {
    setState(scene.getState())
    return scene.subscribe(setState)
  }, [scene])
  return state
}

export interface AgentSessionPanelProps {
  scene: SceneBindingSource
  service?: DesktopAcpService
  /** Reports whether a tool permission is waiting on the user. */
  onAttentionChange?: (pending: boolean) => void
}

/**
 * Create the client inside the effect that owns its teardown.
 *
 * React StrictMode replays mount effects: setup, cleanup, setup. A client held
 * in state from before the replay would already be disposed by the cleanup and
 * its publish calls would be silently ignored. Creating it in the effect makes
 * every setup own a fresh client.
 */
function useOwnedAcpSession(
  service: DesktopAcpService,
): DesktopAcpSession | null {
  const [client, setClient] = useState<DesktopAcpSession | null>(null)

  useEffect(() => {
    const owned = createDesktopAcpSession({ service })
    setClient(owned)
    return () => {
      owned.dispose()
      setClient((current) => (current === owned ? null : current))
    }
  }, [service])

  return client
}

interface AgentSessionPanelSessionProps {
  client: DesktopAcpSession
  scene: SceneBindingSource
  onAttentionChange?: (pending: boolean) => void
}

function AgentSessionPanelSession({
  client,
  scene,
  onAttentionChange,
}: AgentSessionPanelSessionProps) {
  const snapshot = useSyncExternalStore(
    client.subscribe,
    client.getState,
    client.getState,
  )
  const sceneState = useSceneBindingState(scene)
  const loadedClientRef = useRef<DesktopAcpSession | null>(null)
  const permissionPending = snapshot.pendingPermission !== null

  useEffect(() => {
    onAttentionChange?.(permissionPending)
  }, [onAttentionChange, permissionPending])

  useEffect(
    () => () => {
      onAttentionChange?.(false)
    },
    [onAttentionChange],
  )

  useEffect(() => {
    if (loadedClientRef.current === client) {
      return
    }
    loadedClientRef.current = client
    void client.refreshProfiles()
  }, [client])

  useEffect(() => {
    const binding =
      sceneState.registrationId === null
        ? null
        : {
            registrationId: sceneState.registrationId,
            projectGeneration: sceneState.projectGeneration,
          }
    void client.setBinding(binding)
  }, [client, sceneState.registrationId, sceneState.projectGeneration])

  return (
    <AgentSessionPanelView
      snapshot={snapshot}
      projectName={sceneState.projectName}
      onConfigure={() => {
        void client.chooseExecutable()
      }}
      onStart={() => {
        void client.start()
      }}
      onPrompt={(text) => {
        void client.prompt(text)
      }}
      onCancel={() => {
        void client.cancel()
      }}
      onStop={() => {
        void client.stop()
      }}
      onPermission={(optionId) => {
        void client.permission(optionId)
      }}
      onSelectModel={(configId, value) => { void client.setConfig(configId, value) }}
      onSelectProfile={(profileId) => {
        client.selectProfile(profileId)
      }}
      onConsent={(consent) => {
        client.setConsent(consent)
      }}
    />
  )
}

export default function AgentSessionPanel({
  scene,
  service,
  onAttentionChange,
}: AgentSessionPanelProps) {
  const [effectiveService] = useState<DesktopAcpService>(
    () => service ?? createDesktopAcpService(),
  )
  const client = useOwnedAcpSession(effectiveService)

  if (client === null) {
    return null
  }

  return (
    <AgentSessionPanelSession
      client={client}
      scene={scene}
      onAttentionChange={onAttentionChange}
    />
  )
}
