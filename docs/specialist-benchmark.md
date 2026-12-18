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

## Mode C isolated specialist report

`specialist-benchmark-mode-c-fixture.json` and
`specialist-benchmark-mode-c-sample-report.json` extend the recorder for the
deterministic mode C orchestration contract in
[specialist-workflow.md](specialist-workflow.md#isolated-specialist-orchestration-and-bounded-review-loops-mode-c)
(`lowpoly-modler-ej2.11`). The report is a deterministic fixture
(`kind: "specialist-benchmark-mode-c-report"`, `reportKind:
"deterministic-fixture"`, `synthetic: true`, `simulated: true`,
`evidenceStatus: "synthetic-fixture"`, `evidence.provenance:
"simulated-fixture"`, `realModelCalls.attemptedRealCalls: 0`) and never claims
a live model run or a workflow winner (`summary.claimedWin: null`).

The fixture records:

- the matched brief identity and strict version 1 mode C configuration:
  `models.default` plus per-role `byRole` overrides (same model is supported),
  aggregate call/token/cost/wall budget, ordered authoring `stages`,
  `reviewAfter` checkpoints, `maxReviewRounds`, `maxRetriesPerFinding`,
  `contextTimeoutMs` and explicit delegation support/fallback;
- six fresh contexts (`director`, `blockout`, `reviewer`, `geometry`,
  `surface`, fresh `reviewer`) with per-role tool/command filters, included and
  excluded context sections (author self-assessment, handoff transcripts,
  transcripts, credentials, tokens, approvals, author changes and unrestricted
  host tools are excluded), routed finding codes and verification criteria, and
  simulated per-context usage aggregated once;
- a two-round review loop: round 1 measured `revision-required` finding routed
  to `geometry`, round 2 fresh reviewer context pass on the same approved
  views (`front`, `three-quarter`, `side`) with no findings;
- sequential `writeLeases` transitions: blockout acquire/release, geometry
  acquire/release, surface acquire/release (no overlapping writers, no lease
  for reviewer/readers);
- stop-scenario summaries for cancellation (write access released, unresolved
  finding preserved), stalled improvement, loop bound, exhausted token budget
  and unsupported delegation with explicit `staged-single-context` fallback and
  zero executed contexts; every scenario has `approvalChanged: false` and
  `userApprovalClaimed: false`.

Validation rejects synthetic/model evidence confusion, attempted real calls,
isolation leaks (author self-assessment, handoff transcripts, unrestricted host
tools), reviewer write tools/commands, write-lease overlap/reuse, changed or
missing recheck views, missing owner routing, silent unsupported-delegation
fallback, missing unresolved findings on stopped runs, approval claims and
claimed winners. The published sample report is 21,126 bytes (6 contexts, 2
review rounds, 6 lease transitions, simulated 6,500 tokens, USD 0.15, 5,600 ms;
one missing telemetry entry `real-model-runs:not-captured`).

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

# Build and print the deterministic simulated mode C fixture report
node scripts/benchmark/specialist-benchmark.mjs --example-mode-c \
  --out scripts/benchmark/specialist-benchmark-mode-c-sample-report.json

# Validate any mode C fixture offline and build its report
node scripts/benchmark/specialist-benchmark.mjs --mode-c <input.json> [--out report.json]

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
- The mode C fixture/report validates orchestration contract invariants and
  simulated stop scenarios only; it does not measure model ability and does not
  replace the matched live A/B/C evaluation in `lowpoly-modler-ej2.14`.

## Matched live DeepSeek A/B/C evaluation (lowpoly-modler-ej2.14)

`scripts/benchmark/specialist-benchmark-live.mjs` runs the three benchmark
arms on the same matched `specialist-benchmark-brief.json` kiosk brief, helper
build, OpenCode v2.5.1 host, `opencode-go/deepseek-v4.1-flash` default variant
and 120-call / 15-minute per-run budget. Each arm run resets the desktop app to
a fresh disposable blank `Untitled project` at revision 0 (clearing the unsaved
recovery snapshot first) and records only real public MCP helper calls, raw
OpenCode JSONL evidence (ignored), fixed-view renders, helper/editor identity
and blinded render scoring. No fixture data is used as model evidence.

- **A `ordinary-compact`:** one fresh OpenCode `build` context using the
  ordinary compact helper (`--profile compact`, no `--specialist-config`) with
  the deliverable prompt only and no host correction turns.
- **B `staged-single-context`:** one fresh OpenCode `build` context using the
  compact helper with a trusted guided specialist configuration (no top-level
  `role`, shared host brief, guidance/handoff tools, same unfiltered compact
  catalog/tool access, no permission transitions). The deliverable prompt
  additionally asks the model to follow the guided stage sequence through
  `specialist_brief`/`specialist_handoff`.
- **C `staged-isolated-specialists`:** host-orchestrated fresh OpenCode
  contexts one at a time for director → blockout → fresh read-only reviewer
  checkpoint → geometry corrective owner → surface → animation → fresh
  read-only reviewer. Each context uses a role-configured compact helper with
  an explicit top-level `role`, shared host brief baseline and distinct
  delegation `specialistId` under one `runId`. Role contexts use a custom
  OpenCode agent that denies all built-in host tools and allows only
  `lowpoly_modler_*` MCP tools; prompts carry only the bounded deliverable
  brief, role guidance, approved views and, for the corrective geometry
  context, the reviewer's structured finding/verification criterion (never
  credentials, transcripts or author self-assessment). Only one writer context
  runs at a time. The checkpoint reviewer's measured finding is routed back to
  geometry; the final fresh reviewer rechecks the same front,
  three-quarter and side views.

Per-run recorded fields in the committed report's `liveEvaluation` section and
matching schema arms:

- completion/status, final revision vs requested revision 11, per-stage and
  reviewer-routing/correction requests and prompt hashes;
- contexts, fresh/independent/read-only flags, role-configured capability
  flags, per-role tool counts/tools-list wire bytes, helper identity;
- public MCP calls, writes, retries, failures by error code, other host-tool
  calls (excluded from MCP call metrics);
- target visibility checks and occlusion status, retained paint/mapped
  markings, clip integrity (existence, loop/end frame, keys/targets, sampled
  pose/render hashes and motion difference);
- fixed-view render hashes and metadata, blinded deterministic pixel rubric
  score/verdicts, wall latency per run/context, tokens/cost and explicit
  missing telemetry;
- host, editor, model, helper build/fingerprint/tool/wire identity.

The public `render_scene`/`review_model` view presets name the +X side view
`right`, while the matched brief keeps `side` as its fixed target id/view
label. Every live run records `renderViewMapping` (`side -> right`) so the
evaluator renders and measures the same fixed side camera through the public
API without changing the matched brief or target id.

Commands:

```sh
# Live matched capture (app path is a runtime argument; never written in report)
node scripts/benchmark/specialist-benchmark-live.mjs \
  --app "/path/to/Lowpoly Modler.app" \
  --sequence A,B,C \
  --evidence-dir evidence/lowpoly-modler-ej2.14 \
  --report-out scripts/benchmark/specialist-benchmark-live-report.json

# Reuse already captured raw runs and rebuild report/blinded scores
node scripts/benchmark/specialist-benchmark-live.mjs \
  --app "/path/to/Lowpoly Modler.app" \
  --sequence A,B,C --use-existing \
  --evidence-dir evidence/lowpoly-modler-ej2.14 \
  --report-out scripts/benchmark/specialist-benchmark-live-report.json

# Validate the published live model-run report
node scripts/benchmark/specialist-benchmark.mjs \
  --validate-report scripts/benchmark/specialist-benchmark-live-report.json

npx vitest run scripts/benchmark/specialist-benchmark.test.mjs \
  scripts/benchmark/event-recorder.test.mjs \
  scripts/benchmark/five-prompt-benchmark.test.mjs \
  scripts/benchmark/five-prompt-paired.test.mjs
```

### Published matched live sample

Published report: `scripts/benchmark/specialist-benchmark-live-report.json`
(validated by `specialist-benchmark.mjs --validate-report`). Captured
**sample size: 1 matched live run per arm (3 runs total), sequence A → B → C,
no repeated/counterbalanced second trial**; each live arm took roughly 10–15
minutes, so no statistical win is claimed and the sample is descriptive only.

Host/environment identity re-probed at capture: OpenCode `2.5.1` (CLI,
`standalone`, darwin arm64, macOS `27.2.1`); model
`opencode-go/deepseek-v4.1-flash` default variant (version unavailable);
helper buildId `233110c79ab64148`, catalogFingerprint `01c49a8bbb3301d2`,
release compact, binary SHA-256 `6d1a76de…f2e0de`; editor bundle
`dev.lowpolymodler.desktop` `0.1.0`, app binary SHA-256 `a4bea0ec…e20d86`,
git head `cd6166f8…`. Unconfigured A helper: 21 tools / 57,435 wire bytes;
B trusted guided config: 25 tools / 66,747 wire bytes (same compact catalog
plus four opt-in tools, no role/permission transition); C role configs:
director 13/26,662, blockout 15/43,153, geometry 16/53,860, surface
15/36,607, animation 12/28,635, reviewer 11/24,915 (read-only, all tools
`readOnlyHint`), all with explicit top-level roles and distinct delegation
`specialistId`s under one runId.

| Run | Status | Final / requested rev | Calls (failures, retries) | Writes (failed) | Other host calls | Wall | Tokens | Cost | Occlusion (front / 3q visibility) | Paint mapped/painted | Clip | Blinded score |
| --- | --- | --- | --- | --- | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |
| `A-r1` ordinary-compact | completed | 11 / 11 | 84 (7, 0) | 14 (0) | 5 | 612 s | 201,387 | $0 | corrected (5916/5916 = 1.0; 2313/2313 = 1.0) | preserved (3 / 248) | preserved `clip-indicator-scan`, loop, 16 frames, 17 keys, motion proven | 0.625 |
| `B-r1` staged-single-context | timeout (15-min cap; final scene evaluated) | 11 / 11 | 113 (18, 0) | 15 (2, `invalid-batch`) | 1 | 896 s | 250,421 | $0 | corrected (3680/3680 = 1.0; 1499/1633 = 0.918) | preserved (5 / 492) | preserved `indicator-clip`, loop, 24 frames, 9 keys, motion proven | 1.0 |
| `C-r1` staged-isolated-specialists | completed (7 fresh contexts) | 4 / 11 (mismatch) | 53 (7, 0) | 4 (0) | 0 | 630 s | 295,411 | $0 | corrected by evaluator (3870/3870 = 1.0; 1980/1980 = 1.0) | preserved (1 / 66) | preserved `indicator-clip`, loop, 24 frames, 5 keys, motion proven | 0.875 |

Fixed-view render SHA-256 values (front / three-quarter / side) are stored in
each live run's `renders` and schema arm entries; e.g. A `70aac2fb…`,
`526a779f…`, `12788490…`; B `240905f3…`, `51f52f84…`, `b0a269c4…`; C
`54933a25…`, `d0fadf66…`, `154f5899…`.

Per-arm observations:

- **A (`ordinary-compact`)** completed inside the 15-minute budget in one
  context, reached revision 11 and preserved occlusion correction, paint and
  animation. Its deterministic pixel-rubric score was 0.625: framing and
  feature completeness passed, paint/markings were partial (panel pixels
  present, few marking pixels) and the cyan-window criterion failed even
  though `review_model` measured the window fully visible. A received only the
  deliverable prompt (no structured host palette), so its window/panel colors
  did not necessarily match the cyan/blue-grey rubric families; that is a
  prompt-interface difference, not evidence A failed to clear the occlusion.
- **B (`staged-single-context`)** used the guided config and called
  `specialist_brief`/`specialist_handoff` through all six stages (five
  accepted handoffs, revision boundaries 0→2→4→8→11), reached revision 11
  with corrected occlusion, paint and clip preserved, and scored 1.0 on all
  four blinded criteria. It hit the 15-minute wall cap while the model was
  still running after the work was complete (`status: timeout`, final scene
  evaluated). It needed more calls/failures/tokens than A and did not exit
  cleanly within budget in this sample.
- **C (`staged-isolated-specialists`)** ran seven fresh contexts sequentially
  (director 4 calls/12 s → blockout 7/131 s → fresh reviewer 7/41 s → geometry
  8/116 s → surface 10/121 s → animation 9/94 s → fresh reviewer 8/116 s),
  with one writer at a time and only `lowpoly_modler_*` tools per custom role
  agent. The post-blockout reviewer measured the deliberate occlusion and
  routed `front-window-occluded` to geometry; geometry moved the cover and the
  evaluator confirmed the window visible in front and three-quarter views.
  The final fresh reviewer rechecked the same three views (`sameApprovedViews:
  true`) but misread the now-hidden cover target (`part-window-cover` 0
  visible pixels) as window occlusion and returned `revision-required`
  findings, a false positive relative to the evaluator's window-visibility
  measurements. C had the highest token total (295,411) despite the fewest
  calls, finished only at revision 4 versus requested 11 (each role batch
  advanced one revision), used conservative agent prompts to fit the shared
  15-minute cap, and scored 0.875 (paint/markings partial on mapped-face
  rubric; window passed). Its independent checkpoint review provided a real
  finding-routing loop, but context overhead, token cost and the final-review
  false positive did not measure a quality gain over B/A here.

### Recommendation and limitations

On this matched, one-run-per-arm live sample, **the measured gain does not
justify mode C's overhead for this 15-minute small-model kiosk task**: C cost
the most tokens, needed seven contexts and still missed the requested finish
revision and produced a false-positive final review, while A completed within
budget and B achieved the best blinded score but timed out at the wall cap.
Use ordinary compact (A) when completion within a tight wall budget matters;
guided single-context (B) is the more promising structure when palette/markup
guidance matters and the host can tolerate more calls (and should be retried
with a longer budget before claiming a win); reserve isolated specialists (C)
for cases where independent read-only review/routing and strict role tools are
required and the host can afford the extra tokens/context overhead. All roles
used the same model; a stronger/different director model was not evaluated and
must remain a separate run. These are descriptive facts from n=1/arm, not a
statistical win claim.

Telemetry and limitations recorded honestly in the report:

- model version is unavailable; provider-reported cost was measured as `$0`
  for every run (not omitted); B's per-stage role token/cost/time allocations
  are unavailable because OpenCode reports usage per session, not per guided
  stage (listed in `missingTelemetry`); session model-version entries and the
  unavailable separate vision reviewer
  (`vision-reviewer:unavailable:no-separate-vision-capable-reviewer-configured`)
  are explicit missing-telemetry entries. The deterministic pixel rubric has
  no separate vision-capable reviewer model; it saw randomized unlabeled
  `unit-*` folders and reported `sawRunIdentity: false`,
  `sawBuildIdentity: false`.
- The matched brief keeps `side` as target id/view label while public
  `render_scene`/`review_model` presets name that camera `right`; each live run
  records `renderViewMapping: { side: "right" }`.
- Infrastructure/harness attempts are kept separate from the published
  sample under ignored `evidence/lowpoly-modler-ej2.14/attempts/`: the first A
  capture aborted on the side-view render alias before the evaluator fix; four
  earlier C orchestration attempts hit per-context timeout/model stalls
  (including a final-reviewer hang when a preview image was requested, a
  blockout stall, and a geometry timeout) and are not counted as model
  outcomes. The published `C-r1` is the completed real C run.
