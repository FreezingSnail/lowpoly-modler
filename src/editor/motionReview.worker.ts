import { reviewMotion } from './automaticMotionReview'

self.onmessage = ({ data }) => {
  try {
    self.postMessage({ result: reviewMotion(data.document, data.spec) })
  } catch {
    self.postMessage({ error: 'Automatic review requires at most 128 parts and 256 samples.' })
  }
}
