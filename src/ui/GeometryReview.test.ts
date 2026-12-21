import { expect, it } from 'vitest'
import { createAnimationFixture } from '../editor/animationFixtures'
import { EditorSession } from '../editor/session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { geometryFindings } from './GeometryReview'

it('offers a jump to the off-key triangle intersection independently of bounds', () => {
  const { project, clips } = createAnimationFixture()
  const session = new EditorSession({ ...project, clips })
  const api = createLiveEditorApi({ session })
  const revision = session.revision
  const ids = ['arm-tip', 'overlap-marker']
  const result = api.inspectDetails({
    kind: 'motion-analysis', clipId: 'mechanical-reach', targetIds: ids,
    pairs: [{ partIds: ids, clearance: 0.1 }],
    frameRange: { start: 0, end: 14, step: 1 },
  })
  if (result.kind !== 'motion-analysis') throw new Error('Unexpected result')
  const findings = geometryFindings(result)
  expect(findings).toContainEqual({ label: 'First surface intersection', frame: 4 })
  expect(findings.some(({ label }) => label.includes('Bounds'))).toBe(true)
  expect(session.revision).toBe(revision)
})
