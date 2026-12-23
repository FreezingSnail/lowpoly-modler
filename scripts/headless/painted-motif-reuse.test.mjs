import { describe, expect, it } from 'vitest'
import { runPaintedMotifReuseDemo } from './painted-motif-reuse.ts'

describe('headless painted motif reuse recipe', () => {
  it('matches corresponding texels while keeping linked and independent edits explicit', () => {
    const report = runPaintedMotifReuseDemo()
    expect(report.baseline.preflightOk).toBe(true)
    expect(report.shared.preflightOk).toBe(true)
    expect(report.correspondingTexelSamplesMatch).toBe(true)
    expect(report.mirroredOrientationPreserved).toBe(true)
    expect(report.naiveUnflippedMirrorWouldChangeOrientation).toBe(true)
    expect(report.baselineEditIsolation).toBe(true)
    expect(report.intentionalSharedEditCoupling).toBe(true)
    expect(report.independentNeighborUnchanged).toBe(true)
    expect(report.undoRestoresSharedPixels).toBe(true)
    expect(report.patternCandidate.exactMotifMatch).toBe(false)
    expect(report.preserved).toEqual({
      partIds: true,
      faceIds: true,
      transformsAndPivots: true,
      animationTracks: true,
    })
    expect(report.shared.serializedBytes).toBeLessThan(report.baseline.serializedBytes)
    expect(report.shared.commandCount).toBeLessThan(report.baseline.commandCount)
    expect(report.shared.primitiveCount).toBeLessThan(report.baseline.primitiveCount)
  })

  it('produces the same paint samples and serialized costs on repeated runs', () => {
    const first = runPaintedMotifReuseDemo()
    const second = runPaintedMotifReuseDemo()
    expect(first.baseline.samples).toEqual(second.baseline.samples)
    expect(first.shared.samples).toEqual(second.shared.samples)
    expect(first.baseline.serializedBytes).toBe(second.baseline.serializedBytes)
    expect(first.shared.serializedBytes).toBe(second.shared.serializedBytes)
    expect(first.baseline.commandCount).toBe(second.baseline.commandCount)
    expect(first.shared.commandCount).toBe(second.shared.commandCount)
  })
})
