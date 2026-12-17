# Specialist workflow benchmark recording

`scripts/benchmark/specialist-benchmark.mjs` extends the existing benchmark
recorder with a matched recording schema for the opt-in specialist workflow in
[specialist-workflow.md](specialist-workflow.md) (`lowpoly-modler-ej2`). It is
offline-capable and deterministic: fixture evidence is always labelled
simulated and is never presented as a live model run.

## Matched brief and arms

One matched brief lives in
`scripts/benchmark/specialist-benchmark-brief.json`:

- one disposable native project reset before run and discarded afterwards,
- fixed view targets (`front`, `three-quarter`, `side`) with camera, projection,
  yaw, tilt, zoom and padding,
- a deliberate occlusion (`front-window-occluded`) introduced during blockout
  and corrected by geometry,
- one requested finish revision (`11`) that every arm reports against, and
- ordered stages: `director`, `blockout`, `geometry`, `surface`, `animation`,
  `reviewer`.

Arms are fixed by id:

| Arm | Label | Context | Prompts/tools | Review |
| --- | --- | --- | --- | --- |
| `A` | `ordinary-compact` | one single context | ordinary compact | same context |
| `B` | `staged-single-context` | one single context | staged guidance prompts and shared brief/handoff; same unfiltered compact catalog/tool access, no permission transitions | same context |
| `C` | `staged-isolated-specialists` | fresh contexts | stage-specific role-filtered | independent read-only reviewer in a fresh sibling context |

`C` records a parent-child session tree; child sessions carry their own model,
helper identity, role-filtered compact catalog wire bytes, tool calls, usage
and renders.

## Recorded fields

The input schema (`specialist-benchmark-fixture` or
`specialist-benchmark-model-run`) records per arm:

- session tree, context kind, role, independent flag, model/host/helper
  identity and capabilities (`catalogRole`, `roleFiltered`, `readOnly`,
  wire bytes);
- tool events through the existing sanitized event recorder fields, plus
  role/stage tags and optional stable `eventId` (duplicates across sessions are
  rejected);
- per-role tool bytes (request, response, total), tools-list wire bytes, calls,
  failures, retries, successful retries, per-tool counts, tool time, visual
  findings, interventions, renders, tokens, cost, helper/model identity and
  capabilities;
- per-stage baseline/result revisions, stage metrics and handoff revision
  continuity from revision `0` to the requested finish revision;
- explicit finish audit: requested vs actual revision, occlusion corrected,
  paint preserved and animation preserved;
- fixed-target render metadata (view, camera, projection, revision, dimensions,
  sha256) and missing views;
- missing telemetry entries (for example unavailable cost or reasoning tokens)
  rather than inferred values.

The report keeps the existing paired/five-prompt report files unchanged. It
adds `scripts/benchmark/specialist-benchmark-sample-report.json` (simulated
fixture) and `scripts/benchmark/specialist-benchmark-unavailable-report.json`
(explicitly unavailable live arms). Arm B corresponds to the guided
single-context trusted configuration (no top-level `"role"`): its recorded
`capabilities.catalogRole` is `compact`, `roleFiltered` is `false`, and the
same compact `tools/list` bytes apply across stages; per-stage prompts,
catalog choice, token/cost usage and baseline/result revisions stay recorded
for comparison with ordinary arm A and role-filtered fresh-context arm C.
The existing paired profile reports remain unchanged.

## Child-session cost aggregation

Each session records `usage.own`. A parent may also record `usage.subtree` as
a roll-up that includes its own usage and every descendant. Report totals sum
each session's `own` usage exactly once. `subtree` rollups are verified against
the computed descendant sum and are **never added again** to totals, so parent
and child costs cannot be double counted. Role-level allocations
(`roleUsage` in a shared single context) must sum to the session's own fields.

## Simulated versus live evidence

Every report includes:

- `synthetic` and `simulated` flags (fixture: `true`; model run: `false`),
- `reportKind` (`deterministic-fixture` or `model-run`),
- `evidenceStatus` (`synthetic-fixture`, `real-evidence`,
  `partial-real-evidence` or `unavailable`),
- `evidence.provenance` (`simulated-fixture`, `live-model-run` or
  `unavailable`) and
- `realModelCalls` with `attemptedRealCalls`, `synthetic` and a bounded note.

Fixture input must set `synthetic: true` and may not claim real calls. Live
model-run input must not set `synthetic: true`. Unavailable arms carry
`claimedResult: null`, `attemptedRealCalls: 0` and never report tokens or cost.

No live A/B/C model sessions were captured in this environment; the published
unavailable report records that state explicitly and claims no result. The
simulated fixture demonstrates schema and aggregation only.

## Commands

```sh
# Validate deterministic fixture + unavailable report against published samples
node scripts/benchmark/specialist-benchmark.mjs --check-fixtures

# Build and print the simulated fixture report
node scripts/benchmark/specialist-benchmark.mjs --example \
  --out scripts/benchmark/specialist-benchmark-sample-report.json

# Validate any input offline without writing a report
node scripts/benchmark/specialist-benchmark.mjs --dry-run <input.json>

# Record a live (or unavailable) input
node scripts/benchmark/specialist-benchmark.mjs --run <input.json> [--out report.json]
```

```sh
npx vitest run scripts/benchmark/specialist-benchmark.test.mjs \
  scripts/benchmark/event-recorder.test.mjs \
  scripts/benchmark/five-prompt-benchmark.test.mjs \
  scripts/benchmark/five-prompt-paired.test.mjs
```

## Limitations

- Fixture tokens, costs, renders, findings and events are synthetic and do not
  measure model ability.
- Recording does not select a winner or recommend a default workflow; that is
  follow-up `lowpoly-modler-ej2.14` once matched live A/B/C sessions exist.
- Live runs still require configured host/model access and external
  verification of helper/editor build identities.
