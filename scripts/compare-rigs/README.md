# compare-rigs — cross-document Shared Rig family comparison (R3)

Local CLI (no MCP surface, no editor required) that compares the Shared Rig
family contract of two saved native projects and reports, field by field,
whether an animation library authored against one layout can play on the
other — before any GLB is generated.

```sh
npm run compare:rigs -- <expected.lowpoly> <actual.lowpoly> [--json]
# or directly:
node scripts/compare-rigs/main.mjs <expected.lowpoly> <actual.lowpoly> [--json]
```

- Both inputs are read-only; neither file is modified.
- The comparison projects only stable binding names, parent bindings, rest
  fields (position/rotation/scale/pivot), units/up/axes, export profile and
  slot contracts. Document/group/part IDs, mesh order, display labels and
  material names never enter the projection, so renaming meshes or
  reordering mesh records changes no binding.
- Canonicalization: parent-first order with binding-name tie breaks;
  quaternions unit-normalized with canonical sign (q ≡ −q); signed zero and
  number serialization normalized once; digests are lowercase-hex SHA-256
  of the canonical UTF-8 JSON (the stage-model staging convention).
- Rest fields are compared with the existing Shared Rig tolerance
  (`SHARED_RIG_REST_TOLERANCE`); a moved hinge pivot is reported as
  `controls.<binding>.rest.pivot` with expected/actual values.
- Required slot definitions are part of the contract; optional-slot-only
  differences are `info`-severity and do not invalidate a library.
- Invalid declarations (duplicate binding names, parent cycles, unknown
  parents, bad rest shapes) report `status: invalid` and are never approved.

The pure comparer lives in `src/editor/sharedRigCompare.ts`
(`compareRigFamilies`, `canonicalizeRigFamily`, digest helpers,
`rigFamilySourceFromDocument`) for reuse by R4/R5/R6; this CLI is a thin
wrapper around it.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | compatible |
| 1 | I/O error (unreadable input) |
| 2 | usage error |
| 3 | malformed archive, or a document declares no Shared Rig |
| 4 | incompatible or invalid rig definition |

## Development

`planner.mjs` is the pure argument parser; `pipeline.ts` decodes both
archives through the production path and runs the comparer, bootstrapped
under the repo's `tsx` by `main.mjs` (same pattern as `scripts/stage-model`).
Tests: `npx vitest run scripts/compare-rigs src/editor/sharedRigCompare.test.ts`.
