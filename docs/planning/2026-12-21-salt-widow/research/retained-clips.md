# Should repeated clips keep references?

Decision for 5y30 — retain ordinary baked clips for this release. The compact request removes most authoring work while keeping a destination independent. A reference would save substantial document space when repetitions dominate, but it changes what a source edit means. No evidence here establishes a playback benefit.

## Reproduction and costs

Run `npx vitest run --reporter=verbose --silent=false src/scripting/saltWidowMotion.test.ts` from the repository root. The test uses the public frame profile and generated transforms. It verifies each baked pose against an explicit baseline at 481 whole frames and six half frames, plus separate camera evaluation. The shared 3,437-key source exists in both cases and is excluded from incremental sizes.

| Incremental cost | Native destination | Hypothetical linked destination |
| --- | ---: | ---: |
| Stored explicit pose keys | 13,219 | 217 plus four references |
| UTF-8 JSON bytes | 1,269,083 | 21,681 |
| JSON parse and track resolution | 7.58 ms | unmeasured |
| 480 local pose samples | 12.50 ms | unmeasured |

One preflight-warmed run on Darwin arm64, Node 26.0.0 measured 14.94 ms to apply 222 commands in one four-chunk transaction. The array used 32,403 bytes and the complete editor request 32,506 bytes. These numbers exclude transport, compressed archive, renderer and allocator overhead. The estimated linked encoding stores the four repeat descriptors and full independent event tracks. It excludes indexes, dependency hashes and any cache. Reopening here means JSON plus resolution, not ZIP archive I/O. A1 separately checks archive round trip.

## Behavior and compatibility

| Case | Bake | Possible linked design |
| --- | --- | --- |
| Raise a yard key at frame 12 after creating four cycles | Source changes alone | Frames 12, 132, 252 and 372 follow the source unless overridden |
| Adjust frame 132 only | Ordinary key edit | Detach that track or store an override with an explicit interpolation range |
| Remove or retime source | Safe | Reject while referenced or bake dependents first |
| Alias or cycle | Copied vectors and ordinary tracks | Stable ids, no shared mutable keys, reject direct and transitive cycles at load and edit |
| Camera, cuts, markers and texture keys | Independent | Explicit-only lanes, never inherit silently |
| Undo and redo | One editor transaction | Restore dependency graph, source revision and overrides together |
| GLB and older readers | Existing evaluation and export | Resolve to ordinary keys with caps before export or downgrade |
| Legacy archive | Unchanged | New optional versioned table, old clips read as having no references |

For a first experiment use one source and one destination with an override on the second cycle. Compare random access and sequential samples, source invalidation and archive bytes on the same host. Keep the graph depth at one. Use frame modulo duration except for the final held endpoint. Refuse unresolved ids, cycles or expansion beyond native caps before publication. Require exact seam and override parity, reversible detach, deterministic migration and a measured retention win before making linked editing available. No migration is warranted for existing baked clips.
