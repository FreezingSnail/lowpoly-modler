import { reviewMotion } from './automaticMotionReview'

// Stateless per message (W1): the same worker may serve sequential leased
// jobs from the idle pool, so nothing is retained between messages.
self.onmessage = ({ data }) => {
  const requestId = data?.requestId
  try {
    self.postMessage({ requestId, result: reviewMotion(data.document, data.spec) })
  } catch (error) {
    self.postMessage({ requestId, error: error instanceof Error ? error.message : 'Automatic motion review failed.' })
  }
}
