import { describe, expect, it } from 'vitest'
import { EditorSession } from '../editor/session'
import { createTemplateDocument } from '../editor/projectTemplates'
import { createLiveEditorApi } from './liveEditorApi'
import { readGeneratedComponentMarker } from '../editor/generatedComponent'
import { compileProceduralModel } from './proceduralModel'
import type { EditBatchChunk } from './editDsl'

const manyFaces = (id:string,count:number) => ({type:'add-mesh' as const,partId:id,name:id,parentGroupId:'generated-root',position:{x:0,y:0,z:0},vertices:[[0,0,0] as [number,number,number],...Array.from({length:count},(_,i)=>[Math.cos(2*Math.PI*i/count),Math.sin(2*Math.PI*i/count),0] as [number,number,number])],faces:Array.from({length:count},(_,i)=>({indices:[0,i+1,(i+1)%count+1]}))})

describe('restricted generated geometry profile', () => {
  it('preflights and commits 8,944 faces above the ordinary 8,192 cap in one revision', () => {
    const session=new EditorSession(createTemplateDocument('blank'))
    const api=createLiveEditorApi({session})
    const chunks:EditBatchChunk[]=[{commands:[{type:'create-group',groupId:'generated-root',name:'Miner'},manyFaces('mesh-a',2981),manyFaces('mesh-b',2981),manyFaces('mesh-c',2982)]}]
    const request={dslVersion:1,baseRevision:0,label:'generated miner',chunks}
    const normal=api.inspectDetails({kind:'edit-batch-preflight',baseRevision:0,chunks}) as {ok:boolean}
    expect(normal.ok).toBe(false)
    const preview=api.preflightGeneratedComponent!(request)
    expect(preview.ok).toBe(true)
    if (preview.ok) expect(preview.planned.faceCount).toBe(8944)
    expect(session.revision).toBe(0)
    const result=api.executeGeneratedComponent!(request)
    expect(result.ok).toBe(true)
    expect(session.revision).toBe(1)
    expect(session.document.parts.reduce((n,p)=>n+p.mesh.faces.length,0)).toBe(8944)
    expect(readGeneratedComponentMarker(session.document,'generated-root')).toBeNull()
    expect(session.undo()).toBe(true)
    expect(session.document.parts).toHaveLength(0)
    expect(readGeneratedComponentMarker(session.document,'generated-root')).toBeNull()
    expect(session.redo()).toBe(true)
    expect(session.document.parts.reduce((n,p)=>n+p.mesh.faces.length,0)).toBe(8944)
  })
  it('rejects commands outside the generated creation allowlist without mutation', () => {
    const session=new EditorSession(createTemplateDocument('blank'))
    const api=createLiveEditorApi({session})
    const bad={dslVersion:1,baseRevision:0,chunks:[{commands:[{type:'set-part',partId:'x',name:'bad'}]}]}
    expect(api.preflightGeneratedComponent!(bad).ok).toBe(false)
    expect(api.executeGeneratedComponent!(bad).ok).toBe(false)
    expect(session.revision).toBe(0)
  })
  it('regenerates a managed instance with one revision and no-op repeat',()=>{
    const session=new EditorSession(createTemplateDocument('blank'))
    const api=createLiveEditorApi({session})
    const build=(red:number)=>compileProceduralModel({modelKey:'sample',instanceKey:'sample-1',generatorVersion:'1',nodes:[
      {kind:'group',key:'root',name:'Sample'},
      {kind:'mesh',key:'plate',name:'Plate',parent:'root',vertices:[[0,0,0],[1,0,0],[0,1,0]],faces:[{loop:[0,1,2],color:[red,20,30,255]}]},
    ]})
    const initial=build(30), marker={version:1 as const,modelKey:'sample',instanceKey:'sample-1',generatorVersion:'1',packageFingerprint:'a'.repeat(64)}
    const created=api.executeGeneratedComponent!({dslVersion:1,baseRevision:0,chunks:initial.chunks},marker,initial.rootId,initial)
    expect(created.ok).toBe(true)
    const updated=build(180)
    const changed=api.regenerateGeneratedComponent!(updated,initial.rootId,'b'.repeat(64),true)
    expect(changed.ok).toBe(true)
    expect(session.revision).toBe(2)
    expect(session.document.parts[0].mesh.faces[0].baseColor[0]).toBe(180)
    expect(readGeneratedComponentMarker(session.document,initial.rootId)?.packageFingerprint).toBe('b'.repeat(64))
    expect(api.regenerateGeneratedComponent!(updated,initial.rootId,'b'.repeat(64),true).revision).toBe(2)
  })
})
