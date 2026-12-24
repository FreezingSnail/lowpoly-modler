/**
 * A2 UI: animated-clearance report (presentational; no App wiring yet).
 *
 * Props contract for later App integration:
 * - `review`: an `AnimatedClearanceReview` (or null before a run).
 * - `onJumpToFrame(frame, partIds, faceIds)`: App moves the playhead to
 *   `frame` and highlights/selects the affected stable part/face ids.
 * - `onSelectFinding(finding)`: optional extra hook when a finding row is
 *   chosen (same jump still fires).
 * Selecting a finding always jumps to its (first offending) frame with
 * its affected ids; the header button jumps to `review.firstCollision`.
 */
import type { AnimatedClearanceFinding, AnimatedClearanceReview } from '../editor/animatedClearanceReview'

export interface AnimatedClearanceReviewPanelProps {
  review: AnimatedClearanceReview | null
  onJumpToFrame?: (frame: number, partIds: readonly string[], faceIds: readonly string[]) => void
  onSelectFinding?: (finding: AnimatedClearanceFinding) => void
}

export function AnimatedClearanceReviewPanel({ review, onJumpToFrame, onSelectFinding }: AnimatedClearanceReviewPanelProps) {
  if (review === null) return <div data-testid="clearance-empty">No clearance review yet.</div>
  const jump = (frame: number, partIds: readonly string[], faceIds: readonly string[]) =>
    onJumpToFrame?.(frame, partIds, faceIds)
  const untestedText = review.coverage.untested
    .map((u) => `${u.partIds ? u.partIds.join('::') : 'all pairs'} frames ${u.frames[0]}..${u.frames[u.frames.length - 1]} (${u.reason})`)
    .join('; ')
  const counts = review.counts ?? {
    intersections: review.findings.filter((f) => f.kind === 'intersection').length,
    unresolvedContacts: (review.unresolvedContacts ?? review.findings.filter((f) => f.kind === 'unresolved-contact')).length,
    near: review.findings.filter((f) => f.kind === 'near').length,
    intentionalContacts: review.intentional.length,
  }
  const firstContact = review.firstContact ?? (() => {
    const f = (review.unresolvedContacts ?? []).slice().sort((a, b) => a.frame - b.frame || a.partIds[0].localeCompare(b.partIds[0]) || a.partIds[1].localeCompare(b.partIds[1]))[0]
    return f ? { frame: f.frame, partIds: f.partIds, faceIds: f.faceIds, gapM: f.gapM, point: f.point } : null
  })()
  return (
    <div data-testid="animated-clearance-review">
      <div data-testid="clearance-status">{review.status}</div>
      {review.firstCollision ? (
        <button
          type="button"
          data-testid="clearance-jump-first"
          onClick={() => jump(review.firstCollision!.frame, review.firstCollision!.partIds, review.firstCollision!.faceIds)}
        >
          First collision at frame {review.firstCollision.frame}: {review.firstCollision.partIds.join(' + ')}
          {review.firstCollision.faceIds.length > 0 ? ` (${review.firstCollision.faceIds.join(', ')})` : ''}
        </button>
      ) : firstContact ? (
        <button
          type="button"
          data-testid="clearance-jump-first-contact"
          onClick={() => jump(firstContact.frame, firstContact.partIds, firstContact.faceIds)}
        >
          First unresolved contact at frame {firstContact.frame}: {firstContact.partIds.join(' + ')} — gap {firstContact.gapM.toFixed(4)} m
          {firstContact.faceIds.length > 0 ? ` (${firstContact.faceIds.join(', ')})` : ''}
        </button>
      ) : <span data-testid="clearance-no-collision">No collisions or unresolved contacts in tested range.</span>}
      {counts.unresolvedContacts > 0 ? (
        <div role="alert" data-testid="clearance-unresolved-contacts">
          Unresolved contacts: {counts.unresolvedContacts} (within tolerance, not intentional, no triangle intersection) — not clear.
          {(review.unresolvedContacts ?? []).map((f) => `${f.partIds.join(' + ')} @${f.frame} gap ${f.gapM.toFixed(4)} m`).join('; ')}
        </div>
      ) : null}
      {review.status === 'incomplete' ? (
        <div role="alert" data-testid="clearance-incomplete">
          Incomplete coverage — not an all-clear. {review.coverage.incompleteReasons.join('; ')}
          {untestedText ? ` Untested: ${untestedText}.` : ''}
        </div>
      ) : null}
      <ul data-testid="clearance-findings">
        {review.findings.map((f, i) => (
          <li key={`${f.frame}-${f.kind}-${f.partIds.join('-')}-${i}`}>
            <button
              type="button"
              data-testid="clearance-finding"
              data-frame={f.frame}
              onClick={() => { onSelectFinding?.(f); jump(f.frame, f.partIds, f.faceIds) }}
            >
              {f.kind} @ frame {f.frame}: {f.partIds.join(' + ')} — gap {f.gapM.toFixed(4)} m
              {f.faceIds.length > 0 ? ` [${f.faceIds.join(', ')}]` : ''}{f.reason ? ` (${f.reason})` : ''}
            </button>
          </li>
        ))}
      </ul>
      {review.intentional.length > 0 ? (
        <div data-testid="clearance-intentional">
          Intentional contacts: {review.intentional.map((f) => `${f.partIds.join(' + ')} @${f.frame} (${f.reason ?? 'intended'})`).join('; ')}
        </div>
      ) : null}
      <div data-testid="clearance-coverage">
        Tested {review.coverage.exactTestedPairFrames}/{review.coverage.candidatePairFrames} candidate pair-frames
        ({review.pairs.length} pairs, {review.samples.length} samples;
        {counts.intersections} collision(s), {counts.unresolvedContacts} unresolved contact(s), {counts.near} near, {counts.intentionalContacts} intentional contact(s)
        {review.untestedFrames.length > 0 ? `, untested frames ${review.untestedFrames[0]}..${review.untestedFrames[review.untestedFrames.length - 1]}` : ''}).
      </div>
    </div>
  )
}

export default AnimatedClearanceReviewPanel
