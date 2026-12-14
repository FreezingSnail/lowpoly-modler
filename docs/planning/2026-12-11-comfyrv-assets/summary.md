# Comfy RV production roadmap

[Implementation plan](implementation/plan.md) · [Game-side Beads graph](implementation/comfyrv.graph.json)

The [review recorded in Beads](#evidence) established a practical target for the first release. A chair exported from Modler should retain seven surfaces, 84 triangles and its original brown. A Roadliner round trip should preserve one named paint surface so the game can apply sage to one vehicle independently of another.

## Modler dispatch

Run `bd ready -l comfyrv-assets --exclude-type epic`. Start with `bd show lowpoly-modler-xrj.1`. The independent entry points are E1 for export color, S1 for accurate corner movement and W1 for MCP diagnostics.

| Epic | ID | Leaves |
|---|---|---:|
| Export efficient Godot surfaces and preserve solid colors | `lowpoly-modler-xrj` | 5 |
| Preserve game material and node bindings | `lowpoly-modler-opi` | 5 |
| Preserve unlit, emission, texture tint and transparent materials | `lowpoly-modler-cyp` | 6 |
| Author continuous UV layouts and protected paint variants | `lowpoly-modler-1fa` | 7 |
| Expose precision modeling through the existing edit DSL | `lowpoly-modler-e9n` | 6 |
| Author asset conventions, sockets and fit checks | `lowpoly-modler-3vw` | 3 |
| Make model projects reusable and reviewable through MCP | `lowpoly-modler-aa8` | 8 |

The live Modler tracker contains seven epics and 40 leaves with 45 blocking edges. All leaves include a starting location, behavior, test cases, focused commands and an observable demonstration. Use Beads as the sole implementation status record.

## Comfy RV dispatch

The game epic and ten leaf definitions are isolated in the graph. A disposable embedded Beads workspace accepted all 11 nodes and 13 blocking edges. G1 alone was ready. The production game database remained inaccessible during planning because the sandbox could not open its embedded Dolt lock. No game issues were filed in Modler.

From the Modler root in a session with write access to the game workspace, check for existing registrations first. Run the graph creation once only if the label is absent.

```sh
bd -C ../comfyrv list --all -l modler-integration --limit 0
bd -C ../comfyrv create --graph "$PWD/docs/planning/2026-12-11-comfyrv-assets/implementation/comfyrv.graph.json" --json
bd -C ../comfyrv ready -l modler-integration --exclude-type epic
```

Keep the returned G-key to Bead-ID map for dispatch. Assign work through the game's producer under its local instructions. The pilot operates on temporary fixtures until the game accepts native source registration and a new catalog identity. The existing Roadliner remains a reference.

## Evidence

Run `bd show lowpoly-modler-xqo` for measured import, export and Godot behavior. The plan preserves the comparison table and links to the relevant contracts. Planning validation covered parent and blocker edges, ready sets, lint, cycles, local document links and referenced regression test files. Implementation and runtime acceptance are future work.
