import { describe, expect, it } from 'vitest'
import { createProject, validateProjectDocument } from './document'
import { EditorSession } from './session'
import { createClip, editMarker, setClipLength } from './animationEdits'
import { cloneAnimationClips } from './animationClipValidation'
import { decodeProjectArchive, encodeProjectArchive } from '../storage/projectArchive'
import { createLiveEditorApi } from '../scripting/liveEditorApi'

const project = () => createClip(createProject(), { id: 'move', name: 'Move', endFrame: 24 })
describe('passive timeline markers', () => {
  it('edits, inspects, copies and restores annotations without adding animation tracks', () => {
    const session = new EditorSession(project())
    session.apply(editMarker('move', 'a', { frame: 14, name: 'Reach' }))
    session.apply(editMarker('move', 'b', { frame: 3, name: 'Lift' }))
    session.apply(editMarker('move', 'a', { frame: 13, name: 'Hold' }))
    const markers = [{ id: 'b', frame: 3, name: 'Lift' }, { id: 'a', frame: 13, name: 'Hold' }]
    expect(createLiveEditorApi({ session }).inspectDetails({ kind: 'clips' })).toMatchObject({
      items: [{ markers, trackCount: 0 }],
    })
    const copies = cloneAnimationClips(session.document.clips)
    copies[0].markers![0].name = 'Independent copy'
    expect(decodeProjectArchive(encodeProjectArchive(session.document)).clips[0].markers).toEqual(markers)
    session.apply(editMarker('move', 'a', null))
    expect(session.document.clips[0].markers).toHaveLength(1)
    session.undo()
    expect(session.document.clips[0].markers).toEqual(markers)
    expect(() => setClipLength(session.document, 'move', 12)).toThrow(/marker/)
  })
  it('validates frames and ids and preserves unannotated clips', () => {
    const doc = project()
    expect(decodeProjectArchive(encodeProjectArchive(doc)).clips[0]).not.toHaveProperty('markers')
    expect(() => editMarker('move', 'a', { frame: 25, name: 'A' })(doc)).toThrow()
    const marker = { frame: 1, name: 'A', id: 'a' }
    doc.clips[0].markers = [marker, marker]
    expect(validateProjectDocument(doc)).toMatchObject([{ path: 'clips[0].markers[1]' }])
  })
})
