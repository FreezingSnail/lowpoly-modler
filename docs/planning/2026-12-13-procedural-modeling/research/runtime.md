# Native API inventory and runtime decision

The original interpreter branch was retired under lowpoly-modler-av0. The current features use plain JSON data and existing TypeScript functions. No program, VM, expression evaluator, arbitrary callbacks or dynamic loading enter the document or MCP request.

| Existing implementation | Reuse and gap |
|---|---|
| [AddPartCommand and profile types](../../../../src/scripting/editDsl.ts) | add-part accepts optional stable partId. Most profile creators generate IDs. D01 extends the former convention. |
| [Planner](../../../../src/scripting/liveEditorApi.ts) | applyAddPart validates uniqueness. applyTaperPart and applyBendPart already deform stored vertices. Reuse their locks and working-document semantics. |
| [Primitive API](../../../../src/editor/primitives.ts) | Nine menu presets include wedge, chamfered-box and tube. createArcMesh covers partial and complete tori. Existing lathe, sweep, extrude and loft builders have count and validation helpers. Preserve them. |
| [Generated meshes](../../../../src/editor/generatedMesh.ts) | G01 provides countGeneratedMeshInput, buildGeneratedMesh and buildGeneratedPart. Consult the current G02–G05 state before changing their integration. |
| [Mesh adjacency](../../../../src/editor/meshAdjacency.ts) and [face geometry](../../../../src/editor/faceGeometry.ts) | Reuse ordered edges and triangulation. Validate generated loops before publishing. |
| [Desktop render and grants](../../../../src/scripting/desktopSceneClient.ts) | Use existing render and apply. If a measured operation needs background work, [Weld](../../../../src/editor/weldKernel.ts) demonstrates local cancellation. No new scripting worker. |

```mermaid
flowchart LR
  Controls[Numeric controls] --> Math[Bounded interpolation]
  Math --> Native[Native geometry builders]
  Indices[External vertex arrays] --> Native
  Native --> Mesh[Editable mesh]
  Mesh --> Operator[Existing or extended modifier]
  Operator --> Batch[Preview or commit]
```

The old 25-ring fixture establishes the raw payload baseline. The proposed S07 document uses five stations with twelve intervals each between neighboring stations. It has a different shape and sampling density. Use matching sampling and identical controls for like-for-like size and geometry comparisons. The proposed JSON has been checked structurally at planning time. Runtime acceptance awaits implementation.
