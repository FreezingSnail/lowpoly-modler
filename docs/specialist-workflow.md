# Opt-in specialist brief and handoff

The helper supports an opt-in, host-owned specialist workflow contract in
`lowpoly-modler-ej2.1`. Unconfigured helpers keep the exact full (13-tool) and
compact (21-tool) catalogs, their `tools/list` wire bytes, their catalog
fingerprints and their server instructions. Nothing in this contract is part of
the default full or compact catalog.

## Enable

The trusted host supplies one bounded version 1 JSON configuration file:

- CLI: `modler-mcp --specialist-config <path>` (or
  `--specialist-config=<path>`), or
- environment: `MODLER_SPECIALIST_CONFIG=<path>`.

The CLI flag wins over the environment. Invalid, malformed, unknown-field or
oversized configuration fails closed at startup with exit code `2` and no MCP
frames on stdout; stderr carries a bounded reason code and never echoes the
path or file contents.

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

## Host configuration and modeling brief

```json
{
  "version": 1,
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
`geometry`, `surface`, `animation` and `reviewer`; role catalogs and permission
enforcement are separate future increments. View references with `clipId` and
`frame` must supply either both or neither.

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

## Verification

```sh
cargo test --manifest-path src-tauri/crates/modler-mcp/Cargo.toml
npm run mcp:schema:check
```

Durable tests live in `src-tauri/crates/modler-mcp/src/specialist.rs` and
`src-tauri/crates/modler-mcp/tests/stdio.rs`, with disposable fixture scenes
under `src-tauri/crates/modler-mcp/fixtures/specialist-*` and
`transport-specialist-*`.
