/**
 * Pure text/rendering helpers and preview panel for the loop seam report
 * (FL8.14). Every datum shown comes from the read-only source report; the
 * panel never triggers capture, edits, repairs or an extra output frame.
 */

import type { ReactElement } from 'react'
import type {
  ShotSeamIssue,
  ShotSeamIssueCode,
  ShotSeamKind,
  ShotSeamReport,
  ShotSeamSample,
  ShotSeamSampleRole,
  ShotSeamTargetDisplacement,
} from '../export/shotSeam'

export function gifSeamKindLabel(kind: ShotSeamKind): string {
  switch (kind) {
    case 'loop':
      return 'Loop seam'
    case 'one-shot':
      return 'One-shot range'
    case 'ping-pong-turn':
      return 'Ping-pong turn'
    case 'deliberate-cut':
      return 'Deliberate cut'
    case 'missing-coverage':
      return 'Missing coverage'
  }
}

export function gifSeamSampleRoleLabel(role: ShotSeamSampleRole): string {
  switch (role) {
    case 'last-displayed':
      return 'Last displayed'
    case 'boundary':
      return 'Boundary'
    case 'first-displayed':
      return 'First displayed'
    case 'authored-start':
      return 'Authored start'
    case 'previous-displayed':
      return 'Previous displayed'
    case 'second-displayed':
      return 'Second displayed'
  }
}

export function gifSeamIssueLabel(code: ShotSeamIssueCode): string {
  switch (code) {
    case 'camera-position-jump':
      return 'Camera position jump'
    case 'camera-rotation-jump':
      return 'Camera rotation jump'
    case 'lens-discontinuity':
      return 'Lens discontinuity'
    case 'projected-target-shift':
      return 'Projected target shift'
    case 'velocity-jump':
      return 'Velocity jump'
    case 'deliberate-cut':
      return 'Deliberate cut'
    case 'ping-pong-turn':
      return 'Ping-pong turn'
    case 'missing-coverage':
      return 'Missing coverage'
  }
}

function formatNumber(value: number, digits: number): string {
  if (!Number.isFinite(value)) {
    return String(value)
  }
  if (value === 0) {
    return '0'
  }
  const absolute = Math.abs(value)
  if (absolute < 1e-3 || absolute >= 100000) {
    return value.toExponential(3)
  }
  return Number(value.toFixed(digits)).toString()
}

export function gifSeamSampleText(sample: ShotSeamSample): string {
  const frameState = sample.displayed
    ? `sample ${sample.sampleIndex === null ? '?' : sample.sampleIndex + 1}`
    : 'not displayed'
  return `source frame ${sample.sourceFrame} · ${frameState} · ${sample.sampleId}`
}

export function gifSeamIssueText(issue: ShotSeamIssue): string {
  const label = gifSeamIssueLabel(issue.code)
  return `${label}: ${issue.detail} (advisory)`
}

export function gifSeamTargetDisplacementText(
  label: string,
  displacement: ShotSeamTargetDisplacement,
): string {
  if (displacement.pixels === null) {
    return `${label}: unavailable (${displacement.unavailableReason ?? 'missing'})`
  }
  return `${label}: ${formatNumber(displacement.pixels, 3)} px`
}

export function gifSeamReportSummary(report: ShotSeamReport): string {
  const base = gifSeamKindLabel(report.seamKind)
  if (!report.available) {
    return `${base} · ${report.reason ?? 'unavailable'}`
  }
  const findingLabels = report.issues
    .filter(
      (issue) =>
        issue.code !== 'deliberate-cut' &&
        issue.code !== 'ping-pong-turn' &&
        issue.code !== 'missing-coverage',
    )
    .map((issue) => gifSeamIssueLabel(issue.code))
  if (findingLabels.length === 0) {
    return `${base} · no advisory seam findings`
  }
  return `${base} · advisory: ${findingLabels.join(', ')}`
}

export function gifSeamToleranceText(report: ShotSeamReport): string {
  const tolerances = report.tolerances
  return [
    `eye ${formatNumber(tolerances.positionMeters, 6)} m`,
    `rotation ${formatNumber(tolerances.rotationDegrees, 4)}°`,
    `lens fov ${formatNumber(tolerances.lensFovDegrees, 4)}°`,
    `lens ortho ${formatNumber(tolerances.lensOrthoHeight, 6)}`,
    `framing shift ${formatNumber(tolerances.framingShift, 6)}`,
    `target ${formatNumber(tolerances.projectedTargetPixels, 3)} px`,
    `eye velocity ${formatNumber(tolerances.velocityMetersPerSecond, 6)} m/s`,
    `angular velocity ${formatNumber(tolerances.angularVelocityDegreesPerSecond, 4)}°/s`,
  ].join(' · ')
}

export function gifSeamReportDetails(report: ShotSeamReport): readonly string[] {
  const lines: string[] = []
  if (report.startToBoundary !== null) {
    const delta = report.startToBoundary
    lines.push(
      `Start→boundary: eye Δ ${formatNumber(delta.eyeDistance, 6)} m · rotation Δ ${formatNumber(delta.rotationDegrees, 4)}° · ${
        delta.lens.changed
          ? `lens changed${delta.lens.fovDegreesDelta !== null ? ` (fov Δ ${formatNumber(delta.lens.fovDegreesDelta, 4)}°)` : ''}`
          : 'lens matched'
      } · ${gifSeamTargetDisplacementText('target shift', delta.projectedTarget)}`,
    )
  }
  if (report.displayedSeam !== null) {
    const delta = report.displayedSeam
    lines.push(
      `Last→first: eye Δ ${formatNumber(delta.eyeDistance, 6)} m · rotation Δ ${formatNumber(delta.rotationDegrees, 4)}° · ${gifSeamTargetDisplacementText('target shift', delta.projectedTarget)}`,
    )
  }
  if (report.motion !== null) {
    const motion = report.motion
    const eyeJump = motion.eyeVelocityJump
    const angularJump = motion.angularVelocityJump
    lines.push(
      `Near-boundary motion: eye velocity jump ${
        eyeJump === null ? 'unavailable' : `${formatNumber(eyeJump, 6)} m/s`
      } · angular velocity jump ${
        angularJump === null ? 'unavailable' : `${formatNumber(angularJump, 4)}°/s`
      }`,
    )
  }
  return lines
}

export interface GifSeamReportPanelProps {
  readonly report: ShotSeamReport
}

export function GifSeamReportPanel({
  report,
}: GifSeamReportPanelProps): ReactElement {
  const rows: readonly { readonly key: string; readonly sample: ShotSeamSample | null }[] = [
    { key: 'last-displayed', sample: report.samples.lastDisplayed },
    { key: 'boundary', sample: report.samples.boundary },
    { key: 'first-displayed', sample: report.samples.firstDisplayed },
  ]
  const details = gifSeamReportDetails(report)
  return (
    <section
      className="turntable-summary"
      data-gif-seam-report=""
      data-gif-seam-kind={report.seamKind}
      data-gif-seam-advisory="true"
      aria-label="Loop seam and boundary motion report"
    >
      <div data-gif-seam-summary="">{gifSeamReportSummary(report)}</div>
      {report.available && (
        <ul data-gif-seam-samples="">
          {rows.map(({ key, sample }) =>
            sample === null ? null : (
              <li
                key={key}
                data-gif-seam-sample={sample.role}
                data-gif-seam-frame={String(sample.sourceFrame)}
                data-gif-seam-source-id={sample.sourceId}
                data-gif-seam-sample-id={sample.sampleId}
                data-gif-seam-displayed={sample.displayed ? 'true' : 'false'}
              >
                {gifSeamSampleRoleLabel(sample.role)}: {gifSeamSampleText(sample)}
                {sample.role === 'boundary' && report.boundaryOmitted
                  ? ' · loop endpoint intentionally omitted from repeat samples'
                  : ''}
              </li>
            ),
          )}
        </ul>
      )}
      {details.length > 0 && (
        <ul data-gif-seam-details="">
          {details.map((line, index) => (
            <li key={index}>{line}</li>
          ))}
        </ul>
      )}
      {report.issues.length > 0 && (
        <ul data-gif-seam-issues="">
          {report.issues.map((issue, index) => (
            <li
              key={index}
              data-gif-seam-issue={issue.code}
            >
              {gifSeamIssueText(issue)}
            </li>
          ))}
        </ul>
      )}
      {!report.available && report.reason !== null && (
        <small data-gif-seam-reason="">{report.reason}</small>
      )}
      <small data-gif-seam-tolerances="">
        Advisory tolerances (visible, no automatic repair):{' '}
        {gifSeamToleranceText(report)}
      </small>
    </section>
  )
}

export default GifSeamReportPanel
