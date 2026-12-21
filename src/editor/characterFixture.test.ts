import { expect, it } from 'vitest'
import { createLiveEditorApi } from '../scripting/liveEditorApi'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createCharacterFixture } from './characterFixture'
import { savedPoses } from './poseLibrary'
import { EditorSession } from './session'

it('sets only the output camera through the editor and reopens the reference rig', () => {
  const session = new EditorSession(createCharacterFixture())
  const api = createLiveEditorApi({ session })
  expect(api.execute({ dslVersion: 1, baseRevision: 0, commands: [
    { type: 'set-presentation', outputCameraId: 'front' },
  ] })).toMatchObject({ ok: true, revision: 1 })
  const reopened = decodeProjectArchive(encodeProjectArchive(session.document))
  expect(savedPoses(reopened)[0].poses).toHaveLength(2)
  const loaded = createLiveEditorApi({ session: new EditorSession(reopened) })
  expect(loaded.inspectDetails({ kind: 'cameras' })).toMatchObject({
    items: [{ id: 'front', isOutput: true, isDefault: false }, { id: 'side', isOutput: false }],
  })
})
