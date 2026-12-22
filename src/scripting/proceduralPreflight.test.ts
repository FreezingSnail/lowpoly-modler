import { describe, expect, it } from 'vitest'
import { EditorSession } from '../editor/session'
import { createTemplateDocument } from '../editor/projectTemplates'
import { createLiveEditorApi } from './liveEditorApi'
import { compileProceduralModel } from './proceduralModel'

describe('offline generated model preflight', () => {
  it('checks generated loops without mutating and rejects a repeated vertex', () => {
    const session = new EditorSession(createTemplateDocument('blank'))
    const api = createLiveEditorApi({session})
    const good = compileProceduralModel({modelKey:'tri',instanceKey:'tri-1',generatorVersion:'1',nodes:[
      {kind:'group',key:'root',name:'Triangle'},
      {kind:'mesh',key:'mesh',name:'Mesh',parent:'root',vertices:[[0,0,0],[1,0,0],[0,1,0]],faces:[{loop:[0,1,2]}]},
    ]})
    const checked = api.inspectDetails({kind:'edit-batch-preflight',baseRevision:0,chunks:good.chunks}) as {ok:boolean;planned?:{faceCount:number}}
    expect(checked.ok).toBe(true)
    expect(session.revision).toBe(0)
    const bad = compileProceduralModel({modelKey:'tri',instanceKey:'tri-2',generatorVersion:'1',nodes:[
      {kind:'group',key:'root',name:'Triangle'},
      {kind:'mesh',key:'mesh',name:'Mesh',parent:'root',vertices:[[0,0,0],[1,0,0],[0,1,0]],faces:[{loop:[0,0,2]}]},
    ]})
    const rejected = api.inspectDetails({kind:'edit-batch-preflight',baseRevision:0,chunks:bad.chunks}) as {ok:boolean;issues?:Array<{path:string}>}
    expect(rejected.ok).toBe(false)
    expect(rejected.issues?.length).toBeGreaterThan(0)
    expect(session.revision).toBe(0)
  })
})
