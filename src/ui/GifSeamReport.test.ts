import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it, vi } from 'vitest'
import {
  createIdentityTransform,
  createPart,
  createProject,
  type ProjectDocument,
} from '../editor/document'
import type { AnimationClip, CameraPoseKey } from '../editor/animationTypes'
import { createBoxMesh } from '../editor/primitives'
import { gifSampleSchedule } from '../export/gifPlan'
import { planShotSeamReport } from '../export/shotSeam'
import GifExportDialog from './GifExportDialog'
import {
  GifSeamReportPanel,
  gifSeamIssueLabel,
  gifSeamReportDetails,
  gifSeamReportSummary,
  gifSeamSampleText,
  gifSeamToleranceText,
} from './GifSeamReport'

const IDENTITY = { x: 0, y: 0, z: 0, w: 1 }

function key(
  frame: number,
  overrides: Partial<CameraPoseKey> = {},
): CameraPoseKey {
  return {
    frame,
    eye: { x: 0, y: 0, z: 5 },
    rotation: IDENTITY,
    focus: 5,
    fovDegrees: 45,
    ...overrides,
  }
}

function seamDocument(keys: readonly CameraPoseKey[], endFrame = 8): {
  document: ProjectDocument
  clip: AnimationClip
} {
  const clip: AnimationClip = {
    id: 'clip-seam',
    name: 'Seam Clip',
    endFrame,
    loop: true,
    tracks: [],
    cameraTracks: [{ cameraId: 'camera-a', keys: [...keys] }],
  }
  const part = createPart({
    id: 'part-subject',
    name: 'Subject',
    transform: { ...createIdentityTransform(), position: { x: 0, y: 0, z: 0 } },
    mesh: createBoxMesh({ idPrefix: 'subject' }),
  })
  return {
    document: {
      ...createProject({ name: 'Seam UI', parts: [part], clips: [clip] }),
      cameras: [
        {
          id: 'camera-a',
          name: 'Camera A',
          position: { x: 0, y: 0, z: 5 },
          target: { x: 0, y: 0, z: 0 },
          projection: 'perspective',
          fovDegrees: 45,
          near: 0.1,
          far: 100,
        },
      ],
      presentation: { outputCameraId: 'camera-a' },
    },
    clip,
  }
}

function reportFor(
  keys: readonly CameraPoseKey[],
  endFrame = 8,
): ReturnType<typeof planShotSeamReport> {
  const { document, clip } = seamDocument(keys, endFrame)
  const schedule = gifSampleSchedule(clip, {
    repeat: true,
    startFrame: 0,
    endFrame,
    frameStep: 1,
    direction: 'forward',
  })
  return planShotSeamReport({
    document,
    clip,
    source: { kind: 'camera', cameraId: 'camera-a', animated: true },
    schedule,
    width: 256,
    height: 256,
  })
}

describe('GifSeamReport preview panel (FL8.14)', () => {
  it('shows last-displayed, boundary and first samples with source IDs and advisory tolerances', () => {
    const report = reportFor([key(0), key(8)], 8)
    expect(report.available).toBe(true)
    const markup = renderToStaticMarkup(
      createElement(GifSeamReportPanel, { report }),
    )
    expect(markup).toContain('data-gif-seam-report=""')
    expect(markup).toContain('data-gif-seam-kind="loop"')
    expect(markup).toContain('data-gif-seam-advisory="true"')
    expect(markup).toContain('data-gif-seam-sample="last-displayed"')
    expect(markup).toContain('data-gif-seam-frame="7"')
    expect(markup).toContain('data-gif-seam-sample-id="camera:camera-a:animated@frame:7"')
    expect(markup).toContain('data-gif-seam-sample="boundary"')
    expect(markup).toContain('data-gif-seam-frame="8"')
    expect(markup).toContain('data-gif-seam-sample-id="camera:camera-a:animated@frame:8"')
    expect(markup).toContain('data-gif-seam-displayed="false"')
    expect(markup).toContain('data-gif-seam-sample="first-displayed"')
    expect(markup).toContain('data-gif-seam-frame="0"')
    expect(markup).toContain('data-gif-seam-sample-id="camera:camera-a:animated@frame:0"')
    expect(markup).toContain('loop endpoint intentionally omitted')
    expect(markup).toContain('data-gif-seam-tolerances=""')
    expect(markup).toContain('Advisory tolerances')
    expect(markup).not.toContain('<img')
    expect(markup).not.toContain('data-gif-seam-issue')
  })

  it('renders a lens discontinuity and a velocity jump as separate advisory issues', () => {
    const lens = reportFor([key(0, { fovDegrees: 40 }), key(8, { fovDegrees: 50 })], 8)
    const lensMarkup = renderToStaticMarkup(
      createElement(GifSeamReportPanel, { report: lens }),
    )
    expect(lensMarkup).toContain('data-gif-seam-issue="lens-discontinuity"')
    expect(lensMarkup).toContain('Lens discontinuity')
    expect(lensMarkup).not.toContain('data-gif-seam-issue="velocity-jump"')

    const motion = reportFor(
      [
        key(0, { eye: { x: 0, y: 0, z: 5 } }),
        key(4, { eye: { x: 2, y: 0, z: 5 } }),
        key(8, { eye: { x: 0, y: 0, z: 5 } }),
      ],
      8,
    )
    const motionMarkup = renderToStaticMarkup(
      createElement(GifSeamReportPanel, { report: motion }),
    )
    expect(motionMarkup).toContain('data-gif-seam-issue="velocity-jump"')
    expect(motionMarkup).toContain('Velocity jump')
    expect(motionMarkup).not.toContain('data-gif-seam-issue="lens-discontinuity"')
  })

  it('formats pure seam helpers and reports unavailable fit framing', () => {
    const report = reportFor([key(0), key(8)], 8)
    expect(gifSeamIssueLabel('lens-discontinuity')).toBe('Lens discontinuity')
    expect(gifSeamIssueLabel('velocity-jump')).toBe('Velocity jump')
    expect(gifSeamReportSummary(report)).toBe(
      'Loop seam · no advisory seam findings',
    )
    expect(gifSeamReportDetails(report).join(' ')).toContain('Start→boundary:')
    expect(gifSeamReportDetails(report).join(' ')).toContain(
      'Near-boundary motion:',
    )
    expect(gifSeamSampleText(report.samples.boundary!)).toContain(
      'not displayed',
    )
    expect(gifSeamToleranceText(report)).toContain('eye velocity')

    const { document, clip } = seamDocument([key(0), key(8)], 8)
    const fitReport = planShotSeamReport({
      document,
      clip,
      source: { kind: 'fit' },
      schedule: gifSampleSchedule(clip, { repeat: true, frameStep: 1 }),
      width: 256,
      height: 256,
    })
    expect(gifSeamReportSummary(fitReport)).toContain('Missing coverage')
    const fitMarkup = renderToStaticMarkup(
      createElement(GifSeamReportPanel, { report: fitReport }),
    )
    expect(fitMarkup).toContain('data-gif-seam-kind="missing-coverage"')
    expect(fitMarkup).toContain('data-gif-seam-reason=""')
  })

  it('integrates the seam panel into the real GIF dialog preview', () => {
    const { document } = seamDocument(
      [key(0, { fovDegrees: 40 }), key(8, { fovDegrees: 50 })],
      8,
    )
    const markup = renderToStaticMarkup(
      createElement(GifExportDialog, {
        snapshot: {
          document,
          generation: 1,
          openId: 1,
          revision: 1,
          activeClipId: 'clip-seam',
          hiddenPartIds: new Set<string>(),
          headingDegrees: 0,
          tiltDegrees: -20,
          ditheredLighting: true,
          hasStagedPoses: false,
        },
        onClose: vi.fn(),
        onStatus: vi.fn(),
        saveGif: vi.fn(async () => null),
      }),
    )
    expect(markup).toContain('data-gif-seam-report=""')
    expect(markup).toContain('data-gif-seam-kind="loop"')
    expect(markup).toContain(
      'data-gif-seam-sample-id="camera:camera-a:animated@frame:7"',
    )
    expect(markup).toContain(
      'data-gif-seam-sample-id="camera:camera-a:animated@frame:8"',
    )
    expect(markup).toContain(
      'data-gif-seam-sample-id="camera:camera-a:animated@frame:0"',
    )
    expect(markup).toContain('data-gif-seam-issue="lens-discontinuity"')
    expect(markup).toContain('data-gif-seam-tolerances=""')
  })
})
