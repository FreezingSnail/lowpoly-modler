import type {
  AsepritePairingInfo,
  AsepriteStatus,
} from '../desktop/asepriteClient'

export interface ExternalTexturePanelProps {
  status: AsepriteStatus
  pairing: AsepritePairingInfo | null
  targetLabel: string | null
  targetSize: { width: number; height: number } | null
  sharedParts: number
  busy: boolean
  lastApply: { seq: number; changedBytes: number; latencyMs: number } | null
  onStart: () => void
  onCopyCode: () => void
  onDisconnect: () => void
}

export function externalTextureStatusLabel(status: AsepriteStatus): string {
  switch (status.state) {
    case 'idle':
      return 'Not linked'
    case 'pairing':
      return 'Waiting for external app'
    case 'connected':
      return status.clientName
        ? `${status.clientName} connected · opening texture`
        : 'Connected · opening texture'
    case 'linked':
      return status.lastSeq === undefined
        ? 'Linked · waiting for first stroke'
        : `Linked · update ${status.lastSeq}`
    case 'paused':
      return status.reason === undefined
        ? 'Paused'
        : `Paused · ${status.reason}`
    case 'disconnected':
      return `Disconnected${status.reason === undefined ? '' : ` · ${status.reason}`}`
  }
}

export function externalTextureTargetHint(
  label: string | null,
  size: { width: number; height: number } | null,
  sharedParts: number,
): string | null {
  if (label === null) {
    return null
  }
  const dimensions =
    size === null ? '' : ` · ${size.width} × ${size.height}`
  const shared =
    sharedParts > 1 ? ` · shared atlas (${sharedParts} parts)` : ''
  return `${label}${dimensions}${shared}`
}

/** Legacy names kept for the existing Aseprite panel tests and spec hooks. */
export const asepriteStatusLabel = externalTextureStatusLabel
export const asepriteTargetHint = externalTextureTargetHint

export default function ExternalTexturePanel({
  status,
  pairing,
  targetLabel,
  targetSize,
  sharedParts,
  busy,
  lastApply,
  onStart,
  onCopyCode,
  onDisconnect,
}: ExternalTexturePanelProps) {
  const active = status.state === 'pairing' || status.state === 'connected'
  const linked = status.state === 'linked' || status.state === 'paused'
  const hint = externalTextureTargetHint(targetLabel, targetSize, sharedParts)
  const clientName = status.clientName
  return (
    <div
      className="aseprite-panel external-texture-panel"
      data-aseprite-state={status.state}
      data-external-texture-state={status.state}
      data-aseprite-last-apply={
        lastApply === null
          ? undefined
          : `${lastApply.seq}:${lastApply.changedBytes}:${lastApply.latencyMs}`
      }
    >
      <div className="aseprite-panel__header">
        <span>Edit in External App</span>
        <span className="aseprite-panel__status">
          {externalTextureStatusLabel(status)}
        </span>
      </div>
      {targetLabel === null ? (
        <p className="aseprite-panel__hint">
          Select a part with a texture to link one page.
        </p>
      ) : (
        <p className="aseprite-panel__hint" data-aseprite-target={targetLabel}>
          {hint}
        </p>
      )}
      {clientName !== undefined && (active || linked) && (
        <p
          className="external-texture-panel__client"
          data-external-client-name={clientName}
          data-aseprite-client-name={clientName}
        >
          Connected app: {clientName}
        </p>
      )}
      <div className="aseprite-panel__actions">
        <button
          type="button"
          data-aseprite-action="start"
          data-external-texture-action="start"
          disabled={busy || targetLabel === null || active || linked}
          onClick={onStart}
        >
          {active || linked ? 'External link active' : 'Edit in External App'}
        </button>
        <button
          type="button"
          data-aseprite-action="copy"
          disabled={pairing === null || (!active && !linked)}
          onClick={onCopyCode}
        >
          Copy connection code
        </button>
        <button
          type="button"
          data-aseprite-action="disconnect"
          data-external-texture-action="disconnect"
          disabled={!active && !linked && status.state !== 'disconnected'}
          onClick={onDisconnect}
        >
          Disconnect
        </button>
      </div>
      {pairing !== null && (active || linked) && (
        <code className="aseprite-panel__code" data-aseprite-code="">
          {pairing.code}
        </code>
      )}
    </div>
  )
}
