import type {
  AsepritePairingInfo,
  AsepriteStatus,
} from '../desktop/asepriteClient'

export interface AsepritePanelProps {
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

export function asepriteStatusLabel(status: AsepriteStatus): string {
  switch (status.state) {
    case 'idle':
      return 'Not linked'
    case 'pairing':
      return 'Waiting for Aseprite'
    case 'connected':
      return 'Aseprite connected · opening sprite'
    case 'linked':
      return status.lastSeq === undefined
        ? 'Linked · waiting for first stroke'
        : `Linked · update ${status.lastSeq}`
    case 'paused':
      return 'Paused · local edits conflict'
    case 'disconnected':
      return `Disconnected${status.reason === undefined ? '' : ` · ${status.reason}`}`
  }
}

export function asepriteTargetHint(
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

export default function AsepritePanel({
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
}: AsepritePanelProps) {
  const active = status.state === 'pairing' || status.state === 'connected'
  const linked = status.state === 'linked' || status.state === 'paused'
  const hint = asepriteTargetHint(targetLabel, targetSize, sharedParts)
  return (
    <div className="aseprite-panel" data-aseprite-state={status.state}
      data-aseprite-last-apply={
        lastApply === null
          ? undefined
          : `${lastApply.seq}:${lastApply.changedBytes}:${lastApply.latencyMs}`
      }
    >
      <div className="aseprite-panel__header">
        <span>Edit in Aseprite</span>
        <span className="aseprite-panel__status">
          {asepriteStatusLabel(status)}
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
      <div className="aseprite-panel__actions">
        <button
          type="button"
          data-aseprite-action="start"
          disabled={busy || targetLabel === null || active || linked}
          onClick={onStart}
        >
          {active || linked ? 'Aseprite link active' : 'Start pairing'}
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
