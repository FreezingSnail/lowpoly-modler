# Geometry and fidelity

The [native document](../../../../src/editor/document.ts) stores global vertex and face identities, ordered face loops, solid or mapped corners, named material references and face shading. Surface moves and [adjacency](../../../../src/editor/meshAdjacency.ts) depend on shared identity. [Triangulation](../../../../src/editor/faceGeometry.ts) projects loops and repairs collinear boundaries. Keep the [cut regression](../../../../src/editor/cutFace.test.ts) covering the earlier freeze. The document validator checks references and basic shape. Give raw input stronger bounded geometry checks before allocating a candidate.

[Existing builders](../../../../src/editor/primitives.ts) cover extrusion, sweep, lathe and loft. Loft needs 2–32 increasing z stations with 3–32 corresponding CCW points. It does not detect intersections between stations. Its output is appropriate for modest rings. General sampled surfaces and 48 steps need a separate path. Keep current commands compatible. [Weld](../../../../src/editor/weldOperands.ts) assumes solid operands and has more expensive intersection tests. Open generated surfaces are intentional. Avoid an all-pairs scan on the UI thread.

```mermaid
flowchart LR
  Raw[Indexed input] --> Check[Validate loops and incidence]
  Generated[Sampled surfaces] --> Check
  Check --> Mesh[Native mesh]
  Mesh --> Tools[Paint and edit]
  Mesh --> IO[Archive and GLB]
```

## Reproduced baseline

On Dec 13 a Node/tsx probe ran against a blank in-memory EditorSession. One existing loft produced 400 vertices, 386 faces and 19,813 bytes of input. Undo removed the part and redo restored it. This is the control for the compact native DSL example. Run from repository root.

```sh
node --import tsx --input-type=module <<'JS'
import {SplineCurve,Vector2} from 'three';
import { createProject } from './src/editor/document.ts';
import { EditorSession } from './src/editor/session.ts';
import { createLiveEditorApi } from './src/scripting/liveEditorApi.ts';
const curve=values=>new SplineCurve(values.map((v,i)=>new Vector2(i,v)));
const beam=curve([3.2,5,5.8,5.3,4.2,2.5,.42]);
const keel=curve([2,3,3.6,3.25,2.9,1.4,.28]);
const deck=curve([1.2,1.4,1.55,1.5,1.15,.8,.3]);
const shape=x=>Math.sign(x)*Math.abs(x)**.72;
const stations=Array.from({length:25},(_,i)=>{
 const t=i/24, z=60*(t-.5), w=beam.getPoint(t).y, top=deck.getPoint(t).y, bottom=keel.getPoint(t).y;
 const points=Array.from({length:16},(_,j)=>{
  const angle=2*Math.PI*j/16, s=shape(Math.sin(angle));
  return {x:w*shape(Math.cos(angle)), y:.75*t**4+(s>0?top:bottom)*s};
 });
 return {z,points};
});
const session=new EditorSession(createProject());
const batch={dslVersion:1,baseRevision:0,commands:[{type:'loft-profile',name:'Hull',position:{x:0,y:0,z:0},stations,smoothShading:true}]};
const result=createLiveEditorApi({session}).execute(batch);
const mesh=session.document.parts[0]?.mesh;
console.log({result,bytes:JSON.stringify(batch).length,parts:session.document.parts.length,vertices:mesh?.vertices.length,faces:mesh?.faces.length,undo:session.undo(),afterUndo:session.document.parts.length,redo:session.redo(),afterRedo:session.document.parts.length});
JS
```

A second probe used the installed Three.js TubeGeometry with CatmullRomCurve3 through (0,0,0), (2,4,5), (4,5,12), 32 longitudinal steps, radius 0.4, 8 radial steps and an open path. The buffer held 297 positions and 512 triangles. There were 264 distinct positions rounded to five decimals. That rounding is diagnostic only. Preserve separate indices even at seams. For welded loops prefer explicit periodic indexing. [Three.js BufferGeometry](https://threejs.org/docs/pages/BufferGeometry.html) supports both indexed and sequential triangles. [glTF conversion](../../../../src/import/gltfScene.ts) also checks attributes, but its document import, asset loading and material policies are separate from mesh creation.
