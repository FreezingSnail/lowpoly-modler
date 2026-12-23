# M2 contact kernel benchmark decision

Run `node --import tsx scripts/benchmark/contact-review.mjs` from the repository
root with Rust and the `wasm32-unknown-unknown` target installed.

The benchmark builds a persistent TypeScript worker, a persistent native Rust
process, and a Rust/Wasm worker. TypeScript receives a scoped document and
review specification. Both Rust paths receive world-space triangles packed
in JavaScript for the same fixtures and budgets. The report separates packing,
synchronous post time, worker startup and warmed end-to-end time. Pair results
are checked against the TypeScript surface-distance oracle for each candidate
pair and sampled frame. A reversed result order and a zero-budget result both
make the comparator fail as intended.

Fixtures:

- **small-control:** two overlapping box meshes, 2 samples, 24 input triangles.
- **articulated-shells:** ten nested shell parts, root and joint motion, 25
  samples, 2,240 triangles and 225 exact pair checks.
- **near-coplanar-panels:** two 8 by 8 panels separated by 0.002 world units,
  9 samples and a 0.005 tolerance; 147,456 triangle checks produce contact
  frames without an intersection.

The exact-stage time is collected inside the same `reviewMotion` call as the
total. On the two larger fixtures it accounts for 94.9% and 94.8% of direct
TypeScript review time. The Rust prototype still misses the promotion bar:

| Fixture | Direct TypeScript median / p95 | TypeScript worker packed job | Native Rust packed job | Rust/Wasm worker packed job |
| --- | ---: | ---: | ---: | ---: |
| Small control | 0.154 / 0.192 ms | 0.375 / 0.651 ms | 0.185 / 0.566 ms | 0.177 / 1.301 ms |
| Articulated shells | 22.846 / 25.421 ms | 30.705 / 46.463 ms | 27.079 / 28.731 ms | 48.705 / 52.046 ms |
| Near-coplanar panels | 1.476 / 1.649 ms | 2.088 / 2.728 ms | 2.630 / 2.933 ms | 4.758 / 4.986 ms |

Packed Rust/Wasm geometry preparation runs synchronously in the calling
JavaScript thread. Its median was 14.820 ms for the shell fixture and 0.636 ms
for panels. Native and Wasm startup, packing and transport are included in the
job measurements; exact values vary between runs. This run measured worker
startup (TypeScript / persistent native process / Wasm worker) at 150.1 / 45.1
/ 37.8 ms for the control, 153.4 / 2.6 / 46.0 ms for shells and 149.1 / 2.2 /
37.4 ms for panels. The TypeScript worker startup includes the Node `tsx`
loader and is not representative of a browser worker bundle. On this host, the
shell native job improved over the TypeScript worker job by about 11.8%, below
the 20% criterion. It was slower than direct TypeScript. Panels and the small
control were slower than direct TypeScript in both Rust paths. Wasm was slower
than the TypeScript worker on both large fixtures.

**Decision:** keep TypeScript. Do not add a production Rust or Wasm dispatch.
The benchmark-only kernel uses SAT intersection and triangle-distance checks,
with a packed world-space input. Its parity coverage is limited to these
fixtures. Existing [scene intersection tests](../../../../src/scripting/sceneIntersections.test.ts)
continue to cover touching, coplanar, tolerance and degenerate input behavior
for the TypeScript oracle. That is not evidence of general Rust parity.

The benchmark exercises cancellation by terminating worker jobs, stale reply
rejection with an injected out-of-order reply, and worker failure with a
TypeScript fallback. It does not measure a packaged Tauri IPC command or a
browser GPU/UI. Node cannot establish real UI stalls; synchronous packing and
post durations are reported instead. Process RSS is reported as Node's raw
platform high-water unit; heap deltas can be negative after garbage collection.

Run correctness coverage with:

```sh
npm test -- src/scripting/sceneIntersections.test.ts src/editor/automaticMotionReview.test.ts scripts/benchmark/contact-review.test.mjs
```
