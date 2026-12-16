# Performance review • lowpoly-modler-5sr

This read-only review covers large-scene editing, viewport sync, material and texture invalidation, outlines, playback and MCP inspection. GPU frame times, app launch and native IPC latency are outside its scope. The independent collinear-chain freeze is tracked by lowpoly-modler-5qb.

The findings and source line references below describe the code before F01–F09. Use the pre-implementation revision `aa545676` for comparison. The separate implementation team closed lowpoly-modler-5sr during planning. See the [handoff](../summary.md) for selected results and the individual Beads for evidence and limitations.

## Reproduced findings

Read-only probes used the local example/resolute-808/Resolute-808.lowpoly recovery, Node v26.0.0 on Darwin arm64, 836 parts, 12 groups, 13,178 faces, zero named materials and three texture pages. CPU timing used two warmups and nine samples in one process. Compare timings as hints only. Different probes are not additive.

| Step | Observation | Implication |
|---|---|---|
| F01 | Warm sync median 7.93 ms. Computing all part keys with [] took 6.44 ms median, compared to 0.02 ms with omitted materials. | [partRenderKey](../../../../src/viewport/sceneObjects.ts#L92) bypasses its weak cache for an empty array. Both cases have no bindings. Measure full sync again after changing it. |
| F02 | A synthetic bound version of the first part produced equal fingerprints when metallic, roughness and emission strength changed together. | [Material extraction](../../../../src/viewport/meshGeometry.ts#L313) consumes fields omitted by the fingerprint. Test each independently. Existing appearance resolvers also search the list repeatedly. |
| F03 | First-page preview change replaced 836 of 836 part objects, although only eight used that texture. | [Scene sync](../../../../src/viewport/sceneObjects.ts#L929) collapses replacement and preview edits to one boolean. Same-size in-place pixel uploads already have a fast path. |
| F04 | A 32-segment cylinder required 320 linear finds and 10,400 predicate checks for 64 vertices. After doubling local X positions, the 288 outline coordinates for the first ship part were unchanged. | [Extraction](../../../../src/viewport/sceneObjects.ts#L617) repeats searches. [Outline signature](../../../../src/viewport/sceneObjects.ts#L874) omits mesh identity. |
| F06 | 836 group lookup builds each for geometry and intersections, including a one-part intersection scope. Summary built zero. | [geometryWorldPart](../../../../src/scripting/liveEditorApi.ts#L2382) and [worldPart](../../../../src/scripting/sceneIntersections.ts#L76) omit the optional [index](../../../../src/scene/sceneMath.ts#L218). The earlier 4yi.4 viewport fix does not cover queries. |

## Source findings to benchmark first

- F05. [Viewport effects](../../../../src/viewport/Viewport.tsx#L2822) route many unrelated UI changes through full sync. Quantify event counts before moving dependencies.
- F07. [Intersection enumeration](../../../../src/scripting/sceneIntersections.ts#L516) iterates 349,030 possible pairs for 836 parts even if only one is selected, before filtering to at most 835 possible matches. At 5,000 parts all-overlap can materialize 12,497,500 rows. Those are mathematical bounds, not observed ship overlap counts. Retain pagination semantics.
- F08. [inspectSummary](../../../../src/scripting/liveEditorApi.ts#L1359) scans faces twice through sceneTotals. Avoid rescanning without caching mutable selection.
- F09. [Bounds refresh](../../../../src/viewport/sceneObjects.ts#L770) concatenates keys on every pose. Empty pose median was only 0.87 ms here. Profile larger animated scenes before pursuing a more complex strategy.
- [Session validation](../../../../src/editor/session.ts#L349) checks the full document on preview. P03 isolates lighting drafts so action history and validation still run on final changes. Avoid relaxing global validation.

## Reproduction

Run each block independently from the repository root as stdin to `node --import tsx --input-type=module` with the local file. The second block builds intentionally separate in-memory documents. Preserve the source archive. Without the ship, extend [denseSceneProfile](../../../../src/viewport/denseSceneProfile.test.ts) with a grouped synthetic fixture, two texture IDs, mixed mapped faces and bound materials. Never depend on the personal file in CI.

```js
import {readFileSync} from 'node:fs'
import {decodeProjectArchive} from './src/storage/projectArchive.ts'
import {DocumentScene,partRenderKey,collectOutlineSegments} from './src/viewport/sceneObjects.ts'
import {inspectIntersections} from './src/scripting/sceneIntersections.ts'
import {sceneMathStats} from './src/scene/sceneMath.ts'
import {Texture} from 'three'
import {createCylinderMesh} from './src/editor/primitives.ts'
const d=decodeProjectArchive(readFileSync('example/resolute-808/Resolute-808.lowpoly')),sc=new DocumentScene(),sum=(arr,f)=>arr.reduce((a,x)=>a+f(x),0)
const measure=(name,fn)=>{for(let j=0;j<2;j++)fn();const ms=[];for(let i=0;i<9;i++){let t=performance.now();fn();ms.push(+(performance.now()-t).toFixed(2))}console.log(name,ms.sort((a,b)=>a-b))}
console.log(process.version,process.platform,process.arch,d.parts.length,d.groups.length,d.materials?.length,d.textures.length,sum(d.parts,p=>p.mesh.faces.length))
sc.sync(d)
measure('warm-sync',()=>sc.sync(d))
measure('pose-empty',()=>sc.applyPose(d,new Map()))
measure('fingerprint with empty array',()=>{for(const p of d.parts)partRenderKey(p,[])})
measure('fingerprint with undefined',()=>{for(const p of d.parts)partRenderKey(p)})
let t=d.textures[0].id,tex=new Texture(),o=d.parts.map(p=>sc.getPartObject(p.id)),n=d.parts.filter(p=>p.mesh.faces.some(f=>f.textureId===t)).length
sc.setPreviewOverrides(new Map([[t,tex]]));sc.sync(d)
console.log({users:n,replaced:d.parts.filter((p,i)=>o[i]!==sc.getPartObject(p.id)).length})
sc.dispose();tex.dispose()
sceneMathStats.parentLookupBuilds=0
let result=inspectIntersections(d,1,{kind:'intersections',nodeIds:[d.parts[0].id]})
console.log(sceneMathStats,result.items.length,result.nextCursor)
const m=createCylinderMesh({segments:32,idPrefix:'probe'}),part={...d.parts[0],parentGroupId:null,mesh:m}
let checks=0,finds=0;const orig=m.vertices.find.bind(m.vertices)
m.vertices.find=fn=>{finds++;return orig(x=>{checks++;return fn(x)})}
const pts=collectOutlineSegments({...d,parts:[part]},new Set())
console.log({vertices:m.vertices.length,corners:sum(m.faces,f=>f.vertexIds.length),endpoints:pts.length,finds,checks})

```

```text
v26.0.0 darwin arm64 836 12 0 3 13178
warm-sync [
  7.76, 7.78, 7.86,
  7.88, 7.93, 8.36,
  8.45, 8.46, 9.38
]
pose-empty [
  0.81, 0.82, 0.82,
  0.85, 0.87, 0.88,
  0.91, 0.92, 0.92
]
fingerprint with empty array [
  6.24, 6.31, 6.33,
  6.37, 6.44, 6.48,
  6.56, 6.56, 6.97
]
fingerprint with undefined [
  0.02, 0.02, 0.02,
  0.02, 0.02, 0.03,
  0.03, 0.03, 0.03
]
{ users: 8, replaced: 836 }
{ parentLookupBuilds: 836 } 19 null
{
  vertices: 64,
  corners: 192,
  endpoints: 128,
  finds: 320,
  checks: 10400
}

```

```js
import {readFileSync} from 'node:fs'
import {decodeProjectArchive} from './src/storage/projectArchive.ts'
import {DocumentScene,partRenderKey} from './src/viewport/sceneObjects.ts'
import {createLiveEditorApi} from './src/scripting/liveEditorApi.ts'
import {EditorSession} from './src/editor/session.ts'
import {sceneMathStats} from './src/scene/sceneMath.ts'
const d=decodeProjectArchive(readFileSync('example/resolute-808/Resolute-808.lowpoly'))
const part=d.parts[0],p={...part,mesh:{...part.mesh,faces:part.mesh.faces.map(f=>({...f,materialId:'steel'}))}}
const a=[{id:'steel',name:'Steel',color:[100,110,120,255],emissive:[1,2,3]}],b=[{...a[0],metallic:0.7,roughness:0.3,emissiveStrength:2}]
console.log('physical key equal?',partRenderKey(p,a)===partRenderKey(p,b))
const api=createLiveEditorApi({session:new EditorSession(d)})
for(const kind of ['summary','geometry','intersections']){
 sceneMathStats.parentLookupBuilds=0
 const y=api.inspectDetails({kind})
 console.log(kind,sceneMathStats.parentLookupBuilds,y.nextCursor)
}
const sc=new DocumentScene({outlines:true}),first={...d,parts:[part]}
sc.sync(first)
const arr=()=>Array.from(sc.outlineRoot.children[0].geometry.attributes.position.array)
const before=arr()
const doc={...first,parts:[{...part,mesh:{...part.mesh,vertices:part.mesh.vertices.map(v=>({...v,position:{...v.position,x:v.position.x*2}}))}}]}
sc.sync(doc)
const after=arr()
console.log('outline unchanged after x2 mesh',before.length,before.every((x,i)=>x===after[i]))
sc.dispose()
```

```text
physical key equal? true
summary 0 null
geometry 836 { revision: 0, offset: 12 }
intersections 836 { revision: 0, offset: 64 }
outline unchanged after x2 mesh 288 true

```

## Measurement gate

The implementing worker records same-host baseline and candidate, Node/browser version, dimensions and DPR where applicable, scene counts and fixed input. Reuse 100/1,000/5,000 part controls and the small case. Run at least three independent warmed trials, each with at least 30 samples for p50/p95 timing. Compare work counts and cold-result equality first. Record noisy or negative results honestly. Require a repeatable cost reduction in the intended operation and check unrelated paths for regressions. Timing is evidence, never a flaky CI threshold. Keep diagnostic counters test-only where possible. Attach results to the corresponding Bead.
