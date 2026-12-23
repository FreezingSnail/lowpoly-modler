# Clip extension and native transaction review

## Question and evidence

What actually cost 52 writes? The Tempest and GullFlight authoring records from Beads [lowpoly-modler-547n] and the session were inspected without editing the scene. The source had 129 tracks and 3,437 keys including both endpoints. The generated target command list contained 13,219 unique node/frame pairs and one create command. The camera was authored later.

Group the source by node id. Reserve Salvo0–6, Smoke0–6 and Fork for the 15 irregular tracks. For the remaining 114 tracks, emit each key at frame f + 120i for i in 0..3, excluding f = 120 except in the last cycle. Index the original target by node id and frame and compare position, rotation and scale. All 13,002 generated poses matched stored command values. The exceptions contribute 217 ordinary set-key commands. No private geometry, image or exported scene is needed for a synthetic replay.

| Quantity | Original | Proposed model edit |
| --- | ---: | ---: |
| Model commands | 13,220 | 222 |
| Transaction count | 52 | 1 if preflight and host gates pass |
| Serialized command-array characters | 3,126,757 | 46,415 in the in-memory sketch |
| Stored pose count | 13,219 | 13,219 |

These are session counts and a dry comparison of command arrays. They exclude envelopes, receipts, the camera, JSON formatting overhead, discovery, planning reads and retries. The proposed command does not exist yet. No runtime, token, billing, persisted-size or GPU speedup follows from these numbers. A general caller still needs node identities and exception poses.

## Integration points

- [Animation records](../../../../src/editor/animationTypes.ts) use absolute local keys, optional scale and separate camera, cut, marker and texture lanes. [Pose sampling](../../../../src/editor/animationPose.ts) resolves rest and held endpoints, uses linear and quaternion interpolation, and compares effective loop poses. Use those tolerances, including sign-equivalent rotations.
- [Animation edits](../../../../src/editor/animationEdits.ts) replace immutable track arrays. Avoid per-key sorting for bulk copies. Reuse [validation](../../../../src/editor/animationClipValidation.ts) and [fixture helpers](../../../../src/editor/animationFixtures.ts).
- [Declarations](../../../../src/scripting/editBatchDeclarations.ts) and [parser](../../../../src/scripting/editDsl.ts) limit transactions to four chunks of 64. Motion generators have limits of 2,048 per target and 8,192 per command. Four proposed groups of 32, 32, 32 and 18 produce 2,220, 3,716, 3,824 and 3,242 keys in historical order. [IPC](../../../../src-tauri/crates/modler-scene-ipc/src/lib.rs) bounds the actual request to 512 KiB. Verify complete wire size independently.
- [Planner](../../../../src/scripting/liveEditorApi.ts), [preflight](../../../../src/scripting/editPreflight.ts) and [specialist roles](../../../../src-tauri/crates/modler-mcp/src/specialist.rs) must agree on validation, affected clip ids and actor permissions. A journal can evict oversized diffs. A compact success with unavailable journal calls for a fresh read.

```mermaid
flowchart LR
  A[Existing closed tracks] --> B[Select stable nodes]
  B --> C[Count and validate copies]
  C --> D[New native clip]
  E[Irregular keys] --> D
  D --> F[Independent camera lane]
  D --> G[Ordinary playback and undo]
```

A bounded bake addresses dispatch overhead immediately. Defer live clip references until retained-key costs justify archive, evaluator and export changes.
