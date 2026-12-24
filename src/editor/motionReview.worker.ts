import { reviewMotion } from './automaticMotionReview'
import { reviewAnimatedClearance } from './animatedClearanceReview'

// Stateless per message (W1): the same worker may serve sequential leased
// jobs from the idle pool, so nothing is retained between messages.
self.onmessage = ({ data }) => {
  const requestId = data?.requestId
  try {
    const result = data?.kind === 'animated-clearance'
      ? reviewAnimatedClearance(data.document, data.spec)
      : reviewMotion(data.document, data.spec)
    self.postMessage({ requestId, result })
  } catch (error) {
    self.postMessage({ requestId, error: error instanceof Error ? error.message : 'Automatic motion review failed.' })
  }
}
