# Native authoring recipes

Read the active project summary first. Pin the generation and revision supplied by the current editor. These examples use illustrative ids and revisions. Use the current tool catalog to check host support. If a command is absent, retain the source, use supported ordinary key or explicit face edits only when their scope can be verified, and report unavailable telemetry. Skip any render, snapshot or export unless requested.

## Extend a loop

In Animate, pause a looping clip, select the tracks and choose **Repeat Tracks**. Review local motion, missing parents, key counts, duration and excluded lanes. Check the parent tracks you need and choose a fresh name. Cancel leaves the document unchanged. Apply once and scrub across the seam. Undo removes the destination.

The animation specialist can read this page through inspect_scene. Follow nextCursor verbatim with the same scope until null. Restart the read after a stale cursor.

```json
{"query":{"kind":"clip-track-summary","clipId":"short"}}
```

For a 120-frame loop use this apply_edits envelope. First inspect edit-batch-preflight with the same baseRevision and commands. Check repeat.generatedKeyCount and unselectedAnimatedParentIds. Keep camera keys with the cinematographer. Author staggered events with ordinary set-key commands on the destination.

```json
{"dslVersion":1,"baseRevision":0,"commands":[{"type":"create-clip","clipId":"long","name":"Long flight","endFrame":480,"loop":true},{"type":"repeat-node-tracks","sourceClipId":"short","clipId":"long","cycles":4,"nodeIds":["hull"]}]}
```

Repeat 2–32 cycles, up to 32 distinct nodes per command. A track may produce 2,048 keys, a command 8,192, and the whole transaction 16,384 repeated and explicit target pose keys. Use disjoint node sets across commands and exactly one source and destination. For large edits replace commands with up to four chunks of at most 64 commands each. A rejected final command aborts the whole edit. If the reply is lost, inspect summary, clips and destination tracks before considering another action. Never replay an uncertain write automatically.

## Diagnose uneven motion

Read during continuous playback. The unextended viewport-stats query still returns the last frame. This opt-in example uses a two-second window.

```json
{"query":{"kind":"viewport-stats","playbackWindowMs":2000}}
```

Compare observedDurationMs, sampleCount, medianIntervalMs, p95IntervalMs and maxIntervalMs alongside meanCalls and meanTriangles. A partial window or pause limits interpretation. Completed-frame Hz measures render completion on the CPU clock. It cannot identify GPU time, monitor presentation or dropped frames. If timing is stable, inspect the authored frame rate and interpolation before adding keys.

## Adjust cloth while preserving trim

In the desktop editor, open **Paint**, select the part(s), then expand **Solid palette** in the inspector (below Bake detail into normals): pick exact colors, set gain/offset, and apply — one undo step, with mapped/material-bound/transparent faces counted as protected and locked or hidden parts rejected by the same api guards. Locked/hidden parts reject the whole apply — deselect and retry. The draft is discarded when the project, selection or revision changes. For scripted edits use the native palette commands below.

The surface specialist can inspect the original inventory. Read all pages, including pages containing only part totals. Each color lists up to eight part ids and reports any omitted count. Inspect individual parts for precise scope.

```json
{"query":{"kind":"solid-palette","partId":"sail"}}
```

For relative brightness, multiply each original RGB byte by gain (0–4), add offset (−255 to 255), round once and clamp to 0–255. Keep alpha unchanged. For the original stylized look, use a custom table. The first example swatch uses red × 1.32 + 19 rounded to 60 and adds 6 and 15 for green and blue.

```json
{"dslVersion":1,"baseRevision":1,"commands":[{"type":"remap-solid-palette","selector":{"partId":"sail"},"mappings":[{"from":[31,35,43,255],"to":[60,66,75,255]}]}]}
```

Each command examines up to 4,096 faces in one part. Split larger parts into disjoint inclusive faceIndexRange windows within one transaction. Select at most 64 exact opaque source colors. Mapped, material-bound and transparent faces stay protected. Check paletteSkips on preflight. Do not use general mapped paint to emulate an unsupported solid-only operation.
