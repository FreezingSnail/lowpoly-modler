# Painted motif reuse experiment

Run the deterministic native fixture twice:

```sh
node --import tsx scripts/headless/painted-motif-reuse.ts
npm test -- scripts/headless/painted-motif-reuse.test.ts
```

The fixture creates five low-poly feather-shaped strips with stable part and
face IDs, translated placement, and one existing animation track. It compares
two valid `draw-face-shapes` authoring strategies on fresh copies of that same
document. Both preflight at revision zero, apply once, and measure preflight
and apply duration separately. The report’s compact byte count is the UTF-8
size of minified DSL JSON (`JSON.stringify`), not model tokens or host wire
framing.

The per-strip baseline allocates a 128 × 32 sheet per face, projects each face
onto the explicit XZ UV rectangle, and repeats two shape entries on every
strip. The shared strategy uses one sheet and maps the first three faces to
the same rectangle. The translated duplicate intentionally shares edits. The
mirrored neighbor uses `flipU`; both strategies preserve that mapping. The
recolored and independently editable neighbors each keep their own sheet.
Sampled texels cover the four paint-window corners and several interior
points. After the initial parity check, the recipe edits one linked motif,
checks that the shared neighbors reflect that edit while the independent
neighbor does not, then undoes and checks the original pixels.

The built-in `window-grid` pattern is also applied to a clone. It is a useful
example of a supported operation that cannot encode this asymmetric mark, so
the comparison reports a mismatch and keeps the explicit shapes. Reusing a
sheet couples later paint edits anywhere the faces share its UV area. Use
separate sheets or verified separate UV rectangles whenever motifs need
independent edits. Do not deduplicate identical-looking neighbors by default.

One run during implementation reported:

| Strategy | JSON bytes | Commands | Shape primitives | Preflight | Apply | Repairs |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Per strip | 3,468 | 15 | 10 | 6.22 ms | 1.77 ms | 0 |
| Shared linked group + separate variants | 2,481 | 11 | 6 | 0.44 ms | 0.58 ms | 0 |

That run reduced the serialized batch by 987 bytes (28.5%), four commands,
and four shape primitives. It sampled the corresponding paint-window corners
and interiors with equal texels, preserved the mirror orientation, and
preserved all part IDs, face IDs, transforms, pivots, and the animation track.

Times vary by process and machine; the runner prints the actual values for
each run. This synthetic fixture reports no editor host timings and no token
telemetry. It establishes paint-sheet/UV reuse behavior for newly authored
faces only. It does not convert, delete, recreate, or edit an existing mesh;
it leaves its IDs, transforms, pivots, and animation track intact. No new DSL
operation is indicated by this example.
