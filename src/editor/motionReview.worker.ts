import { reviewMotion } from './automaticMotionReview'

self.onmessage = ({ data }) => {
  const { requestId } = data
  try {
    self.postMessage({ requestId, result: reviewMotion(data.document, data.spec) })
  } catch (error) {
    self.postMessage({ requestId, error: error instanceof Error ? error.message : 'Automatic motion review failed.' })
  }
}
