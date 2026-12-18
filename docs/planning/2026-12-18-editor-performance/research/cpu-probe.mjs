// Run from the Lowpoly Modler repository root with Node 26 and installed dependencies.
// This is a read-only CPU probe. No browser, WebGL, Tauri, localStorage or project writes.
// Optional positional arguments select one or more cases. The A/B variants exist only in memory.
import {spawnSync} from 'node:child_process'
import {readFileSync} from 'node:fs'
import {resolve} from 'node:path'

const adaptRecovery = s=>s.replaceAll("'../storage/projectArchive'","'./src/storage/projectArchive'").replaceAll("'./document'","'./src/editor/document'").replace(/import type \{ ProjectDocument \}[\s\S]*?from '.\/src\/storage\/projectArchive'/,'').replaceAll('createUnsavedRecoverySnapshot','cachedSnapshot').replace('bytesToBase64(encodeProjectArchive(input.document))','memo(input.document,current)').replace(/bytesToBase64\(\s*encodeProjectArchive\(input.savedDocument\),\s*\)/,'memo(input.savedDocument,baseline)')
const kernels = readFileSync('src/paint/normalBakeKernel.test.ts','utf8')
const helpers = kernels.slice(kernels.indexOf('const SIZE = '),kernels.indexOf('function texel('))

// Group counts assume each opaque mesh can use a single run per material index.
// Timings use a synthetic camera, the median vertex-count part and the first clip.
// Recovery and bake probes report medians over five runs following warmup.
// The caching variants are experiments. They do not modify application files.
const common = `import {readFileSync} from 'node:fs'
import {decodeProjectArchive,encodeProjectArchive} from './src/storage/projectArchive'
import {createUnsavedRecoverySnapshot} from './src/editor/unsavedRecovery'
import {DocumentScene} from './src/viewport/sceneObjects'
const paths=['example/meridian/Meridian.lowpoly','example/hadal-garden/Hadal-Garden.lowpoly','docs/planning/2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly']
const measure=(f)=>{const t=performance.now();const val=f();return [Math.round((performance.now()-t)*10)/10,val]}
const median=(times)=>[...times].sort((a,b)=>a-b)[Math.floor(times.length/2)]
`
const cases = {
  groups: common + `
for(const path of [...paths,paths[1].replace('.lowpoly','-Optimized.lowpoly'),paths[1].replace('.lowpoly','-Titanium.lowpoly'),'example/nereid-abyss/Abyss.lowpoly']){
 const d=decodeProjectArchive(new Uint8Array(readFileSync(path)))
 const scene=new DocumentScene();scene.sync(d)
 const rows=scene.root.children.map(obj=>{
  const groups=obj.geometry.groups
  const m=Array.isArray(obj.material)?obj.material:[obj.material]
  const opaque=m.every(mat=>!mat.transparent&&mat.depthWrite)
  return {obj:obj.name,n:groups.length,uniq:new Set(groups.map(g=>g.materialIndex)).size,opaque}
 }).sort((a,b)=>b.n-a.n)
 const totals=rows.reduce((s,r)=>s+(r.opaque?r.uniq:r.n),0)
 console.log({path,parts:d.parts.length,currentGroups:scene.renderSubmissionCount(),oneGroupPerOpaqueMaterial:totals,nonOpaque:rows.filter(r=>!r.opaque).length,top:rows.slice(0,2)})
 scene.dispose()
}`,
  scene: common + `
import * as THREE from 'three'
import {isPointOccluded} from './src/viewport/shapeVisibility'
import {sampleClipPose,resolveClipTracks} from './src/editor/animationPose'
function sample(f,n=21,w=5){
 for(let i=0;i<w;i++)f(i)
 const a=Array.from({length:n},(_,i)=>measure(()=>f(i))[0]).sort((a,b)=>a-b)
 return {med:median(a),p95:a[Math.floor(n*.95)]}
}
for(const path of paths.slice(1)){
 const d=decodeProjectArchive(new Uint8Array(readFileSync(path)))
 const scene=new DocumentScene();const t=measure(()=>scene.sync(d))[0]
 const order=[...d.parts].sort((a,b)=>a.mesh.vertices.length-b.mesh.vertices.length)
 const part=order[Math.floor(order.length/2)]
 const edit=(i)=>({...d,parts:d.parts.map(p=>p===part?{...p,position:{...p.position,x:p.position.x+0.001*(i+1)}}:p)})
 const edits=Array.from({length:21},(_,i)=>edit(i))
 const transform=sample(i=>scene.sync(edits[i]))
 scene.sync(d)
 const pose=sample(i=>scene.applyPose(d,new Map([[part.id,edits[i].parts[d.parts.indexOf(part)]]])))
 scene.sync(d)
 console.log({path,t,transform,pose,name:part.name,vertices:part.mesh.vertices.length,submissions:scene.renderSubmissionCount()})
 const box=scene.visibleBounds(),center=box.getCenter(new THREE.Vector3()),diameter=box.getSize(new THREE.Vector3()).length()
 const camera=new THREE.PerspectiveCamera(55,1024/730,0.01,diameter*5)
 camera.position.copy(center).addScaledVector(new THREE.Vector3(1,1,1).normalize(),diameter*1.3);camera.lookAt(center);camera.updateMatrixWorld(true);scene.root.updateMatrixWorld(true)
 const rc=new THREE.Raycaster(),mat=scene.getPartObject(part.id).object.matrixWorld
 const points=part.mesh.vertices.map(v=>new THREE.Vector3(v.position.x,v.position.y,v.position.z).applyMatrix4(mat))
 const test=()=>points.filter(v=>isPointOccluded(v,camera,rc,scene.root.children,{viewportWidth:1024,viewportHeight:730})).length
 console.log({hidden:test(),occlusion:sample(test,11,3)})
 if(d.clips.length){const tracks=resolveClipTracks(d,d.clips[0]);console.log({clip:d.clips[0].name,tracks:tracks.length,anim:sample(i=>scene.applyPose(d,sampleClipPose(tracks,(i*3)%(d.clips[0].endFrame+1))),100,15)})}
 scene.dispose()
}`,
  recovery: common + `
for (const path of paths){
 const buffer=new Uint8Array(readFileSync(path))
 const d=decodeProjectArchive(buffer)
 const edit={...d,parts:d.parts.map((p,i)=>i?p:{...p,name:p.name+' A'})}
 const args={document:edit,savedDocument:d,revision:1,generation:1,lifecycleGeneration:1,savedRevision:0,selection:{partIds:[],groupIds:[],faceIds:[]}}
 const run=()=>measure(()=>createUnsavedRecoverySnapshot(args))
 const [cold,result]=run()
 const times=Array.from({length:5},()=>run()[0])
 const enc=Array.from({length:3},()=>measure(()=>encodeProjectArchive(edit))[0])
 console.log({path,parts:d.parts.length,faces:d.parts.reduce((s,p)=>s+p.mesh.faces.length,0),textures:d.textures.length,cold,chars:result?.length,times,median:median(times),singleEncode:median(enc)})
}`,
  cachedRecovery: common + `
import assert from 'node:assert/strict'
const memo=(key,fn)=>{if(key!==fn.key){fn.result=bytesToBase64(encodeProjectArchive(key));fn.key=key}return fn.result}
const current={},baseline={}
__RECOVERY__
for(const path of paths.slice(1)){
 const d=decodeProjectArchive(new Uint8Array(readFileSync(path)))
 const makeArgs=i=>({document:{...d,parts:d.parts.map((p,j)=>j?p:{...p,name:p.name+' '+i})},savedDocument:d,revision:i,generation:1,lifecycleGeneration:1,savedRevision:0,selection:{partIds:[],groupIds:[],faceIds:[]}})
 const run=(args)=>measure(()=>cachedSnapshot(args))
 run(makeArgs(1))
 const changed=[],selection=[],clone=[]
 for(let i=2;i<7;i++){
  const args=makeArgs(i)
  const [ms,payload]=run(args)
  changed.push(ms)
  const [sm,s]=run({...args,selection:{...args.selection,partIds:[d.parts[0].id]}})
  selection.push(sm)
  assert(s&&payload)
  const p=JSON.parse(payload),q=JSON.parse(s)
  assert.equal(p.documentB64,q.documentB64);assert.equal(p.savedDocumentB64,q.savedDocumentB64)
  assert.equal(q.selection.partIds[0],d.parts[0].id)
  clone.push(measure(()=>structuredClone(args.document))[0])
  if(i===6){
    const restored=parseUnsavedRecoverySnapshot(s)
    assert.equal(restored.document.parts[0].name,args.document.parts[0].name)
    assert.equal(restored.savedDocument.parts[0].name,d.parts[0].name)
  }
 }
 console.log({path,changed,selection,clone,changedMedian:median(changed),selectionMedian:median(selection),cloneMedian:median(clone)})
}`,
  bakeComparison: common + `
import {bakeNormalsKernel} from './src/paint/normalBakeKernel'
__HELPERS__
import {stripTypeScriptTypes} from 'node:module'
import assert from 'node:assert/strict'
const original=readFileSync('src/paint/normalBakeKernel.ts','utf8')
const start=original.indexOf('  for (let gx = minGx;')
const end=original.indexOf('  for (const i of index.large)',start)
if(start<0||end<0)throw Error("source mismatch")
const alt=original.slice(0,start)+\`
  const prev=index.prev
  if(!prev||prev.minGx!==minGx||prev.maxGx!==maxGx||prev.minGy!==minGy||prev.maxGy!==maxGy||prev.minGz!==minGz||prev.maxGz!==maxGz){
    const buckets=[]
\`+original.slice(start,end).replace('for (const i of bucket) consider(i)','buckets.push(bucket)')+\`
    index.prev={minGx,maxGx,minGy,maxGy,minGz,maxGz,buckets}
  }
  for(const bucket of index.prev.buckets)for(const i of bucket)consider(i)
\`+original.slice(end)
const loadKernel=async src=>(await import('data:text/javascript;base64,'+Buffer.from(stripTypeScriptTypes(src)).toString('base64'))).bakeNormalsKernel
const a=await loadKernel(original),b=await loadKernel(alt)
for(const size of [256,512]){
 const req=makeRequest();req.pages[0].width=size;req.pages[0].height=size;req.pages[0].triangles=quadReceiver([0,0,1,1])
 const reference=a(req)
 assert(reference.ok)
 assert.deepStrictEqual(reference,b(req))
 const x=[],y=[]
 for(let i=0;i<5;i++){
  for(const fn of i%2?[b,a]:[a,b]){
   const [ms,result]=measure(()=>fn(req))
   assert.deepStrictEqual(reference,result)
   ;(fn===a?x:y).push(ms)
  }
 }
 console.log({size,x,y,original:median(x),cached:median(y)})
}`,
  bakeScaling: common + `
import {bakeNormalsKernel} from './src/paint/normalBakeKernel'
__HELPERS__
for(const size of [256,512,1024]){
 const req=makeRequest();req.pages[0].width=size;req.pages[0].height=size;req.pages[0].triangles=quadReceiver([0,0,1,1])
 const [cold,result]=measure(()=>bakeNormalsKernel(req))
 if(!result.ok)throw Error(JSON.stringify(result))
 const times=Array.from({length:5},()=>measure(()=>bakeNormalsKernel(req))[0])
 console.log({size,cold,times,med:median(times),stats:result.pages[0].stats})
}`,
}
const selected=process.argv.length>2?process.argv.slice(2):Object.keys(cases)
for (const name of selected) {
 if(!Object.hasOwn(cases,name))throw Error('Choose '+Object.keys(cases).join(', '))
 console.log('\n'+name+' (times in milliseconds)')
 const input=cases[name].replace('__HELPERS__',()=>helpers).replace('__RECOVERY__',()=>adaptRecovery(readFileSync('src/editor/unsavedRecovery.ts','utf8')))
 const build=spawnSync(resolve('node_modules/.bin/esbuild'),['--bundle','--platform=node','--format=esm','--log-level=error','--packages=external','--loader=ts'],{input,encoding:'utf8',maxBuffer:32*1024*1024})
 if(build.status!==0)throw Error(build.stderr)
 const child=spawnSync(process.execPath,['--input-type=module'],{input:build.stdout,stdio:['pipe','inherit','inherit']})
 if(child.status!==0)process.exit(child.status??1)
}

