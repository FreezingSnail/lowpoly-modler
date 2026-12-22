// Run with: node --import tsx scripts/headless/generated-component.integration.mjs
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { createDesktopSceneClient } from '../../src/scripting/desktopSceneClient.ts'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi.ts'
import { compileProceduralModel } from '../../src/scripting/proceduralModel.ts'
import { readGeneratedComponentMarker } from '../../src/editor/generatedComponent.ts'
import { createGroup, createPart, createProject } from '../../src/editor/document.ts'
import { createBoxMesh } from '../../src/editor/primitives.ts'
import { EditorSession } from '../../src/editor/session.ts'
import { decodeProjectArchive, encodeProjectArchive } from '../../src/storage/projectArchive.ts'

const generation='project#generated-integration.session.0'
const grant={grantId:'integration-grant',attachmentId:'integration-attachment',clientName:'modler-mcp',projectGeneration:1}
const original= createProject({id:'generated-integration',name:'Generated integration',groups:[createGroup({id:'existing-parent',name:'Existing frame',transform:{position:{x:10,y:0,z:0},rotation:{x:0,y:0,z:0,w:1},scale:{x:1,y:1,z:1},pivot:{x:0,y:0,z:0}}})],parts:[createPart({id:'unrelated-object',name:'Unrelated object',parentGroupId:'existing-parent',mesh:createBoxMesh({idPrefix:'unrelated-object'})})]})
const session=new EditorSession(original)
const api=createLiveEditorApi({session})
let channel
let reply
let dropReply=false
let requestIndex=0
const client=createDesktopSceneClient({api,getGeneration:()=>1,createChannel:()=>channel={onmessage:null},invoke:async(command,args)=>{
  if(command==='scene_reply') { if(!dropReply) reply?.(args.result); else dropReply=false }
  return {registrationId:'generated-integration-registration',projectGeneration:1,projectName:'Generated integration',activeGrant:grant}
}})
await client.subscribeScene('Generated integration')

const packageFor=(drillTip=2,generatorVersion='1')=>compileProceduralModel({modelKey:'miner-fixture',instanceKey:'integration-miner',generatorVersion,nodes:[
  {kind:'group',key:'root',name:'Miner',transform:{position:[0,0,0]}},
  {kind:'mesh',key:'cab',name:'Cab',parent:'root',vertices:[[-1,0,0],[0,0,0],[-1,1,0]],faces:[{loop:[0,1,2],color:[50,70,90,255]}]},
  {kind:'mesh',key:'drill',name:'Drill',parent:'root',vertices:[[0,0,0],[drillTip,0,0],[0,1,0]],faces:[{loop:[0,1,2],color:[130,130,130,255]}]},
]})
const summary=()=>api.inspectDetails({kind:'summary'})
function requestFor(pkg,{mode='apply',operation='create',targetRootId,parentGroupId,translation}={}) {
  const bytes=deflateSync(Buffer.from(JSON.stringify(pkg)))
  const digest=createHash('sha256').update(bytes).digest('hex')
  const artifactId=createHash('sha256').update(`${digest}:artifact`).digest('hex').slice(0,32)
  const s=summary()
  return {action:'generatedComponent',query:{mode,operation,...(targetRootId?{targetRootId}:{}),generation:s.generation,baseRevision:session.revision,artifactId,digest,compressedBytes:bytes.toString('base64'),...(parentGroupId?{parentGroupId}:{}),...(translation?{translation}:{})}}
}
async function send(payload,{loseReply=false}={}) {
  if(loseReply) dropReply=true
  const resultPromise=new Promise(resolve=>{reply=resolve})
  channel.onmessage({type:'request',request:{...grant,requestId:`generated-${requestIndex++}`,expiresAt:Date.now()+10000,...payload}})
  if(loseReply) { await new Promise(resolve=>setTimeout(resolve,30)); return null }
  return await resultPromise
}

const first=packageFor(2)
assert.equal(typeof summary().generation,'string')
assert.ok(summary().generation.length>0)
const unauthorized=requestFor(first)
channel.onmessage({type:'request',request:{...grant,grantId:'wrong-grant',requestId:'unauthorized-generated-create',expiresAt:Date.now()+10000,...unauthorized}})
await new Promise(resolve=>setTimeout(resolve,20))
assert.equal(session.revision,0,'a request without the active real grant is ignored')
const preview=await send(requestFor(first,{mode:'preflight',parentGroupId:'existing-parent',translation:{x:2,y:3,z:4}}))
assert.equal(preview.data.ok,true)
assert.equal(session.revision,0,'preflight does not mutate')
const created=await send(requestFor(first,{parentGroupId:'existing-parent',translation:{x:2,y:3,z:4}}))
assert.equal(created.data.ok,true)
assert.equal(created.data.revision,1)
assert.equal(created.data.counts.partCount,2)
assert.equal(created.data.counts.faceCount,2)
assert.equal(created.data.packageFingerprint.length,64)
assert.deepEqual(created.data.worldBounds.min,{x:11,y:3,z:4})
assert.deepEqual(created.data.worldBounds.max,{x:14,y:4,z:4})
assert.equal(session.document.parts.some(part=>part.id==='unrelated-object'),true)
assert.ok(readGeneratedComponentMarker(session.document,first.rootId))

assert.equal(session.undo(),true,'creation undo')
assert.equal(readGeneratedComponentMarker(session.document,first.rootId),null)
assert.equal(session.redo(),true,'creation redo')
assert.equal(readGeneratedComponentMarker(session.document,first.rootId)?.instanceKey,'integration-miner')
const saved=decodeProjectArchive(encodeProjectArchive(session.committedDocument))
assert.equal(readGeneratedComponentMarker(saved,first.rootId)?.packageFingerprint,created.data.packageFingerprint,'archive reopen retains marker')

const noOp=await send(requestFor(first,{operation:'regenerate',targetRootId:first.rootId}))
assert.equal(noOp.data.ok,true)
assert.equal(session.revision,3,'identical regeneration creates no history')

const manualColor=api.execute({dslVersion:1,baseRevision:3,commands:[{type:'set-part',partId:'gen-integration-miner-cab',baseColor:[220,30,40,255]}]})
assert.equal(manualColor.ok,true)
const manualOnly=await send(requestFor(first,{operation:'regenerate',targetRootId:first.rootId}))
assert.equal(manualOnly.data.ok,true)
assert.deepEqual(session.document.parts.find(part=>part.id==='gen-integration-miner-cab').mesh.faces[0].baseColor,[220,30,40,255])
assert.equal(session.revision,4,'manual-only override is preserved without generator history')

const wider=packageFor(2.5,'2')
const changed=await send(requestFor(wider,{operation:'regenerate',targetRootId:first.rootId}))
assert.equal(changed.data.ok,true)
assert.equal(session.revision,5)
assert.equal(session.document.parts.find(part=>part.id==='gen-integration-miner-drill').mesh.vertices[1].position.x,2.5)
assert.deepEqual(session.document.parts.find(part=>part.id==='gen-integration-miner-cab').mesh.faces[0].baseColor,[220,30,40,255])
const reopenedAfterRegen=decodeProjectArchive(encodeProjectArchive(session.committedDocument))
assert.equal(reopenedAfterRegen.parts.find(part=>part.id==='gen-integration-miner-drill').mesh.vertices[1].position.x,2.5)
assert.equal(readGeneratedComponentMarker(reopenedAfterRegen,first.rootId)?.packageFingerprint,changed.data.packageFingerprint)
assert.equal(session.undo(),true,'regeneration undo')
assert.equal(session.document.parts.find(part=>part.id==='gen-integration-miner-drill').mesh.vertices[1].position.x,2)
assert.equal(session.redo(),true,'regeneration redo')
assert.equal(session.document.parts.find(part=>part.id==='gen-integration-miner-drill').mesh.vertices[1].position.x,2.5)

const lost=await send(requestFor(packageFor(3,'3'),{operation:'regenerate',targetRootId:first.rootId}),{loseReply:true})
assert.equal(lost,null,'simulated lost acknowledgement is not replayed')
assert.equal(session.revision,8)
assert.equal(session.document.parts.find(part=>part.id==='gen-integration-miner-drill').mesh.vertices[1].position.x,3)
const stale=await send({...requestFor(packageFor(3,'3'),{operation:'regenerate',targetRootId:first.rootId}),query:{...requestFor(packageFor(3,'3'),{operation:'regenerate',targetRootId:first.rootId}).query,baseRevision:7}})
assert.equal(stale.data.code,'stale-revision')
assert.equal(session.revision,8)

const liveDrill=session.document.parts.find(part=>part.id==='gen-integration-miner-drill')
const moved=api.execute({dslVersion:1,baseRevision:8,commands:[{type:'move-vertices',partId:liveDrill.id,vertexIds:[liveDrill.mesh.vertices[1].id],delta:{x:0.25,y:0,z:0}}]})
assert.equal(moved.ok,true)
const conflict=await send(requestFor(packageFor(3.5,'4'),{operation:'regenerate',targetRootId:first.rootId}))
assert.equal(conflict.data.ok,false)
assert.match(conflict.data.issues[0].path,/drill/)
assert.equal(session.revision,9,'conflict leaves document unchanged')
assert.equal(session.document.parts.find(part=>part.id==='gen-integration-miner-drill').mesh.vertices[1].position.x,3.25)

await client.unsubscribeScene()
process.stdout.write(JSON.stringify({ok:true,creationRevision:1,regenerationRevision:8,conflictRevision:9,rootId:first.rootId,counts:created.data.counts,worldBounds:created.data.worldBounds,packageFingerprint:created.data.packageFingerprint})+'\n')
