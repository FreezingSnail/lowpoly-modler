import { validateProjectDocument } from './document'
import { EditorSession } from './session'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { describe, expect, it } from 'vitest'
import { createAgentStressFixture } from './agentStressFixture'

describe('createAgentStressFixture', () => {
  it('builds stable IDs and the expected scene counts for the same seed', () => {
    const first = createAgentStressFixture(17)
    const second = createAgentStressFixture(17)

    expect(validateProjectDocument(first)).toEqual([])
    expect(first.parts.reduce((count, part) => count + part.mesh.faces.reduce(
      (n, face) => n + face.vertexIds.length - 2, 0), 0)).toBe(27068)
    const sample = (project: typeof first) => {
      const session = new EditorSession(project)
      const api = createLiveEditorApi({ session })
      const result = api.inspectDetails({ kind: 'motion-analysis', clipId: 'clip-0',
        targetIds: ['fold-0', 'fold-1'], frameRange: { start: 10, end: 12, step: 1 } })
      api.inspectDetails({ kind: 'simplify-preview', groupId: 'environment' })
      expect(session.revision).toBe(0)
      expect(session.canUndo).toBe(false)
      return result
    }
    expect(sample(first)).toEqual(sample(second))
    expect(first.parts).toHaveLength(49)
    expect(first.clips).toHaveLength(9)
    expect(first.cameras).toHaveLength(2)
    expect(first.parts.map(({ id }) => id)).toEqual(second.parts.map(({ id }) => id))
    expect(first.clips.map(({ id }) => id)).toEqual(second.clips.map(({ id }) => id))
  })
})
