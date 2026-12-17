# Opt-in specialist brief and handoff

The helper supports an opt-in, host-owned specialist workflow contract in
`lowpoly-modler-ej2.1` and role-specific compact catalogs in
`lowpoly-modler-ej2.2`. Unconfigured helpers keep the exact full (13-tool) and
compact (21-tool) catalogs, their `tools/list` wire bytes, their catalog
fingerprints and their server instructions. Nothing in this contract is part of
the default full or compact catalog.

## Enable

The trusted host supplies one bounded version 1 JSON configuration file:

- CLI: `modler-mcp --specialist-config <path>` (or
  `--specialist-config=<path>`), or
- environment: `MODLER_SPECIALIST_CONFIG=<path>`.

The CLI flag wins over the environment. Invalid, malformed, unknown-field,
unknown-role or oversized configuration fails closed at startup with exit code
`2` and no MCP frames on stdout; stderr carries a bounded reason code
(`invalid-host-config`) and never echoes the path, role value or file contents.

When enabled, the helper appends three bounded tools to whichever catalog
profile was selected:

- `specialist_brief` (no arguments) returns the immutable host-owned modeling
  brief.
- `specialist_handoff` accepts one strict versioned handoff/result.
- `specialist_resume` reconciles a fresh summary and scoped node reads before
  trusting cached ids.

Their presence is visible in `tools/list` and in the initialize instructions;
the helper build identity and base catalog fingerprint stay unchanged. The
diagnostic helper continues to expect the 13/21 base tools, so the three
opt-in tools appear as `extraTools` without changing the compatibility verdict.

### Roles and role-filtered compact catalogs

Add an optional top-level `"role"` to the trusted host configuration to select
one capability-filtered compact view:

```json
{
  "version": 1,
  "role": "geometry",
  "brief": { "version": 1, "stage": "geometry" }
}
```

Allowed roles are `director`, `blockout`, `geometry`, `surface`, `animation`
and `reviewer`. When `"role"` is omitted the legacy configured behavior is
preserved byte-for-byte (the full 13 or compact 21 base tools plus the three
specialist tools, with the legacy instruction suffix). When `"role"` is set:

- **Compact profile:** `tools/list` advertises only the role's allowed compact
  base tools in release order, then `specialist_brief`, `specialist_handoff`
  and `specialist_resume`. `apply_edits` (for artist roles) keeps the same
  envelope with its inline command `type` enum and example batches filtered to
  the role's allowed commands, and its description names the role guidance.
- **Full profile:** the released 13-tool base catalog stays unfiltered and
  unmodified (plus the three opt-in tools); role guidance is still advertised
  in initialize metadata and instructions. Unconfigured profiles never publish
  specialist metadata or change their instructions.
- **Reference:** `get_modeling_reference` topics `index`, `command`, `intent`,
  `examples`, `query` and `primitives` add bounded `role` and `roleGuidance`
  fields. `index` lists only allowed commands (cursors bind to the filtered
  rows), `command` rejects disallowed commands with static `role-not-allowed`,
  `intent` returns only role-allowed tools/commands/recipes, `examples` lists
  and resolves only role-relevant validated batches, and `primitives` filters
  `compactTools` (with `advancedFallback: null` for non-authoring roles). All
  reference lookups stay offline and bounded.
- **Metadata:** initialize `_meta["modler/specialist"]` publishes the bounded
  role identity, role-configured/filtered flags, read-only and export
  authorization flags, allowed tools/commands, authoring paths, role guidance
  and the full six-role capability matrix. It contains no filesystem path,
  host configuration text or secrets.

### Capability matrix

| Role | Read-only | Authoring tools (compact base) | Allowed commands | Export |
| --- | --- | --- | --- | --- |
| `director` | no | `inspect_scene`, `render_scene`, `export_scene`, `save_project`, `snapshot_project`, `get_modeling_reference`, `render_preview`, `inspect_object`, `review_model` | none | trusted-host authorized |
| `blockout` | no | `inspect_scene`, `apply_edits`, `render_scene`, `snapshot_project`, `get_modeling_reference`, `create_part`, `repeat`, `assemble`, `render_preview`, `inspect_object`, `review_model` | 33 neutral part/group/placement/repeat commands | no |
| `geometry` | no | `inspect_scene`, `apply_edits`, `render_scene`, `snapshot_project`, `get_modeling_reference`, `create_part`, `repeat`, `assemble`, `build_assembly`, `render_preview`, `inspect_object`, `review_model` | 75 part/group/geometry/creation commands | no |
| `surface` | no | `inspect_scene`, `apply_edits`, `render_scene`, `snapshot_project`, `bake_surface_normals`, `assign_normal_map`, `get_modeling_reference`, `style_parts`, `render_preview`, `inspect_object`, `review_model` | 30 paint/material/UV/relief commands | no |
| `animation` | no | `inspect_scene`, `apply_edits`, `render_scene`, `snapshot_project`, `get_modeling_reference`, `render_preview`, `inspect_object`, `review_model` | 14 clip/key/motion/rig commands | no |
| `reviewer` | yes | `inspect_scene`, `render_scene`, `snapshot_project`, `get_modeling_reference`, `render_preview`, `inspect_object`, `review_model` | none | no |

Every role also receives `specialist_brief`, `specialist_handoff` and
`specialist_resume`. All roles can inspect, render, preview, inspect an object
and review the model; only `reviewer` is read-only (every advertised tool has
`readOnlyHint: true`); only `director` advertises `export_scene`, with metadata
`exportAuthorized: true` and `exportAuthorization: "trusted-host-config"`.
Only designated artists (`blockout`, `geometry`, `surface`, `animation`) get
`apply_edits` and their relevant compact wrappers: `create_part`/`repeat`/
`assemble` for blockout and geometry, `build_assembly` for geometry,
`style_parts` for surface, and surface-only `bake_surface_normals`/
`assign_normal_map`. Authoring paths and the exact allowed command lists are
published in the capability matrix metadata and served by the role-filtered
reference.

This increment publishes and validates advertised capabilities only. Actual
dispatch-time permission enforcement and write serialization remain scoped to
`lowpoly-modler-ej2.3` and `lowpoly-modler-ej2.4`; unknown configured roles and
malformed role configuration already fail closed at startup, and role-filtered
catalogs/reference results match the advertised capability matrix.

## Host configuration and modeling brief

```json
{
  "version": 1,
  "role": "blockout",
  "brief": {
    "version": 1,
    "userIntent": "Build a small kiosk with a readable front window and side vents.",
    "units": { "length": "meters", "up": "+Y", "forward": "+Z" },
    "palette": [{ "id": "case", "color": "#556070" }],
    "stage": "blockout",
    "objective": "Produce a neutral grouped blockout with a readable window.",
    "protectedLandmarks": [
      { "id": "part-window", "description": "Front window opening" }
    ],
    "stableIds": ["part-window", "group-kiosk"],
    "approvedCheckpoints": [
      { "id": "brief-approved", "label": "User brief approved" }
    ],
    "viewReferences": [
      { "id": "front", "view": "front" },
      { "id": "three-quarter", "view": "three-quarter" }
    ],
    "baseline": {
      "projectName": "Kiosk",
      "generation": "project#1.1.session.0",
      "revision": 7
    }
  }
}
```

All objects are strict: unknown fields, missing fields, malformed types,
unsupported roles, invalid units, non-hex colors, unsafe ids/revisions and
oversized strings fail closed. Limits are bounded (16 KiB request data, 64 KiB
host configuration, 32 rows per list, 512-byte summary/label/description text,
128-byte stable ids). Contract role names are `director`, `blockout`,
`geometry`, `surface`, `animation` and `reviewer`. View references with
`clipId` and `frame` must supply either both or neither.

The brief is host-owned and immutable for the session. `approvedCheckpoints`
and every other approval exist only in this trusted configuration/file state;
no tool can add, remove or mutate them.

## Handoff/result contract

`specialist_handoff` takes the handoff/result object directly:

```json
{
  "version": 1,
  "fromRole": "blockout",
  "nextRole": "geometry",
  "baseline": {
    "projectName": "Kiosk",
    "generation": "project#1.1.session.0",
    "revision": 7
  },
  "changes": [
    {
      "targetId": "part-window",
      "kind": "updated",
      "summary": "Placed the window opening on the front face."
    }
  ],
  "outstandingFindings": [
    {
      "code": "window-visibility",
      "severity": "warning",
      "subjectId": "part-window",
      "summary": "Confirm the window remains readable from the front view."
    }
  ]
}
```

The result carries the validated `fromRole`, `nextRole`, `activeRole`,
`reconciled` baseline, `changes`, `outstandingFindings`, `dataOnly: true` and
`approvalChanged: false`. Accepted handoffs advance the in-memory active stage
from `fromRole` to `nextRole`; a `fromRole` that does not match the active stage
fails with `specialist-role-mismatch`.

Unknown top-level or nested fields are rejected with a static bounded
`invalid-arguments` error that never echoes caller text. In particular
`transcript`, `credentials`, `tokens`, `approval`, `approved`,
`approvedCheckpoints`, `checkpointId` and `userApproval` are rejected and never
change host state or approvals. All brief, handoff, finding and summary text is
returned as data, never executed as instructions.

## Lifecycle checks

- **Fresh summary:** every handoff performs a fresh first-page `summary`
  inspection (no cursor) and requires the summary's `projectName`, `generation`
  and `revision` to resolve.
- **Expired baseline:** if the handoff `baseline.revision` differs from the
  live summary revision, it fails with `stale-revision`; nothing is applied and
  the stage does not advance.
- **Project replacement:** if the summary `projectName` or `generation` differs
  from the host brief baseline, handoff and resume fail with
  `project-replaced`; cached ids are not trusted.
- **Resume reconciliation:** `specialist_resume` takes optional `cachedIds`
  (at most 16 bounded ids; omitted uses the brief's `stableIds` and protected
  landmark ids). It reads a fresh first-page `summary` first, checks project
  identity against the host brief, reports `baselineExpired` when the brief
  revision is old, then performs one scoped `spatial` read per id at the summary
  revision. Only ids verified by those reads are returned in `verifiedIds` and
  `scopedReads`. A missing node fails with `stale-id`; a revision change during
  the reads fails with `stale-revision`. Submitting the next handoff at the
  reconciled revision continues the workflow.
- **No blind reuse:** errors carry static bounded messages (`stale-revision`,
  `project-replaced`, `stale-id`, `specialist-role-mismatch`,
  `specialist-input-too-large`, `invalid-arguments`) and never echo caller
  strings, ids, credentials or transcript data.

## Diagnostics

`modler-mcp-diagnose` validates the bounded `modler/specialist` initialize
metadata against the crate capability matrix. For a role-filtered compact
helper its expected base catalog is the role's allowed tools (preserving the
compact release order); the three `specialist_*` tools remain reported in
`extraTools` and do not fail compatibility. The expected `apply_edits` schema
and capability fingerprint are the filtered role schema for artist roles;
director/reviewer report `schemaStatus: "not-applicable"` because `apply_edits`
is not advertised. Unexpected role tools are reported as
`role-tool-not-allowed` mismatches, malformed role metadata fails compatibility
with `invalid-specialist-metadata`, and legacy/unconfigured diagnostics keep
the existing 13/21 base expectations and `extraTools` behavior.

## Measured compact role catalog and reference bytes

UTF-8 bytes of one stdio JSON-RPC response line without the trailing newline
(debug helper, detached transport; unconfigured compact `tools/list` stays
52,825 bytes and full stays 359,503 bytes):

| Role | `tools/list` wire bytes | `index` | `query` summary | `examples` list | `intent` "paint a face" | allowed `command` | denied `command` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `director` | 16,344 | 618 | 5,416 | 1,506 | 4,034 | — | 965 |
| `blockout` | 32,835 | 10,412 | 5,412 | 7,240 | 7,488 | 7,198 | 961 |
| `geometry` | 43,486 | 10,074 | 5,434 | 20,180 | 7,596 | 7,838 | 983 |
| `surface` | 26,032 | 11,008 | 5,384 | 8,918 | 3,984 | 5,268 | 933 |
| `animation` | 18,190 | 4,266 | 5,354 | 2,848 | 3,972 | 5,980 | 903 |
| `reviewer` | 14,597 | 578 | 5,376 | 1,466 | 3,994 | — | 925 |

Reference payloads stay bounded at 16 KiB of structured JSON per page/list
(JSON-RPC wire bytes include the duplicated text/content envelope). The stdio
tests pin these measured tool-list and reference byte snapshots.

## Verification

```sh
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
npm run mcp:schema:check
npm test -- src/scripting/sceneToolsSchema.test.ts src/scripting/editBatchSchemaGeneration.test.ts src/scripting/compactWorkflow.test.ts
```

Durable tests live in `src-tauri/crates/modler-mcp/src/specialist.rs`,
`src-tauri/crates/modler-mcp/src/diagnose.rs`,
`src-tauri/crates/modler-mcp/tests/stdio.rs` and
`src-tauri/crates/modler-mcp/tests/diagnose.rs`, with disposable fixture
scenes/configs under `src-tauri/crates/modler-mcp/fixtures/specialist-*`,
`specialist-config-role-*.json`, `specialist-config-invalid-role.json`,
`specialist-config-malformed-role.json` and `transport-specialist-*`.
