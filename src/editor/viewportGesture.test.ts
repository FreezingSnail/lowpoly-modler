import { describe, expect, it } from 'vitest'
import { ViewportGesture } from './viewportGesture'

describe('ViewportGesture', () => {
  it('accepts callbacks only from the originating gesture', () => {
    const gesture = new ViewportGesture()
    const first = gesture.begin()
    expect(gesture.isCurrent(first)).toBe(true)

    gesture.cancel()
    expect(gesture.isCurrent(first)).toBe(false)
    expect(gesture.end(first)).toBe(false)
  })

  it('does not let a late callback end the next gesture', () => {
    const gesture = new ViewportGesture()
    const first = gesture.begin()
    gesture.cancel()
    const second = gesture.begin()

    expect(gesture.end(first)).toBe(false)
    expect(gesture.isCurrent(second)).toBe(true)
    expect(gesture.end(second)).toBe(true)
    expect(gesture.isCurrent(second)).toBe(false)
  })

  it('never lets a callback without an originating token end a gesture', () => {
    const gesture = new ViewportGesture()
    gesture.begin()

    expect(gesture.isCurrent(undefined)).toBe(false)
    expect(gesture.end(undefined)).toBe(false)
    expect(gesture.end(null)).toBe(false)
    expect(gesture.isCurrent(1)).toBe(true)
  })

  it('issues a distinct token for every gesture', () => {
    const gesture = new ViewportGesture()
    const first = gesture.begin()
    gesture.cancel()
    const second = gesture.begin()
    expect(second).not.toBe(first)
  })

  it('keeps a callback bound to the gesture it began with', () => {
    const gesture = new ViewportGesture()
    const first = gesture.begin()
    // The viewport captures this token when the gesture starts and passes it to
    // every preview/release callback, so a late release can only end `first`.
    const releaseFirst = (): boolean => gesture.end(first)
    const previewFirst = (): boolean => gesture.isCurrent(first)

    gesture.cancel()
    const second = gesture.begin()

    expect(previewFirst()).toBe(false)
    expect(releaseFirst()).toBe(false)
    expect(gesture.isCurrent(second)).toBe(true)
  })
})
