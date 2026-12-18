# Inspecting animated projects

The r118 to r120 pass needed the Nereid hierarchy and its 13 pose keys, then verification of 118 tracks and 22 normal maps. The session's group query and key filter were rejected. [The key reader](../../../../src/scripting/liveEditorApi.ts) currently pages every key in clip order and returns resolved scale. Filtering must precede page offsets. [The DSL](../../../../src/scripting/editDsl.ts) already allows a clip and frame on spatial and contact reads.

```mermaid
flowchart LR
  Query --> Scope --> Sample[sampleClipPose]
  Sample --> Bounds[Transform mesh vertices]
  Sample --> Gaps[Contact search]
  Bounds --> Evidence
  Gaps --> Evidence
```

Reuse [editor pose evaluation](../../../../src/editor/animationPose.ts), [contact distances](../../../../src/editor/contactGraph.ts) and [triangle intersection](../../../../src/scripting/sceneIntersections.ts). The contact search has 512 pair and 250,000 triangle limits. A missing edge in a thresholded graph cannot establish a minimum distance. The whole range needs explicit work accounting. Never interpret finite samples as continuous collision detection.

[Scene rendering](../../../../src/scripting/sceneRender.ts) already measures mapped and normal-mapped surface area. The mapped hull sheets were initially uniform paints with separate normal images. A recolor changed the addressed pixels while keeping the maps byte-identical. Count stored texels separately from mapped area. [Surface evidence](../../../../src/scripting/surfaceEvidence.ts) is geometric coplanarity analysis, a different responsibility.
