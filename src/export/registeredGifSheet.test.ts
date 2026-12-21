import { expect, it, vi } from 'vitest'
import { createAgentStressFixture } from '../editor/agentStressFixture'
import { planGifExport } from './gifPlan'
import { exportRegisteredGifSheet } from './registeredGifSheet'
import { openGifCaptureSession, type GifCaptureSession } from './gifRenderer'

vi.mock('./gifRenderer', () => ({ openGifCaptureSession: vi.fn() }))

it('registers each clip to one static camera, labels every frame and releases captures', async () => {
  const project = createAgentStressFixture()
  project.clips = project.clips.slice(0, 8)
  for (const clip of project.clips) clip.endFrame = 24
  const clip = project.clips[0]
  const snapshot = { document: project, clip, hiddenPartIds: new Set<string>(),
    headingDegrees: 0, tiltDegrees: 0, ditheredLighting: false,
    source: { kind: 'camera' as const, cameraId: project.cameras![0].id },
    plan: planGifExport(project, clip.id, { width: 96, height: 48, frameStep: 24 }) }
  const labels: string[] = []
  const dispose = vi.fn()
  const captureFrame = vi.fn(() => new Uint8Array(96 * 48 * 4))
  vi.mocked(openGifCaptureSession).mockResolvedValue({ captureFrame, dispose } as unknown as GifCaptureSession)
  const context = { fillRect() {}, putImageData() {}, fillText: (text: string) => labels.push(text),
    getImageData: () => ({ data: new Uint8Array(96 * 48 * 4) }) }
  vi.stubGlobal('document', { createElement: () => ({ getContext: () => context }) })
  vi.stubGlobal('ImageData', class {})
  try {
    await expect(exportRegisteredGifSheet({ ...snapshot, source: { kind: 'fit' } }, {})).rejects.toThrow(/static/)
    const bytes = await exportRegisteredGifSheet(snapshot, {})
    expect(bytes.length).toBeLessThan(20_000_000)
    expect(labels).toEqual([...project.clips, ...project.clips].map(c => c.name))
    expect(dispose).toHaveBeenCalledTimes(8)
    expect(vi.mocked(openGifCaptureSession).mock.calls.map(([input]) => input.source)).toEqual(Array(8).fill(snapshot.source))
  } finally { vi.unstubAllGlobals() }
})
