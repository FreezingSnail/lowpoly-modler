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
release compact, binary SHA-256 `6d1a76de…f2e0de` (historical captured
identity preserved; the live runner's current expected helper identity is listed
under the Hadal live runner below); editor bundle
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

## Hadal Garden refinement scenario (lowpoly-modler-4m0.17)

`scripts/benchmark/specialist-benchmark-hadal-scenario.json` is the version 1
offline-scored refinement scenario for the original Hadal Garden retrospective.
It pins the source content separately from the fresh editor revision:

- source archive `Hadal-Garden.lowpoly` SHA-256
  `ba8b7a32fb21a037a5b82a999220d35cd7564f02f6ce594a6f214572a5aab77d`,
- reset policy: fresh isolated session revision `0` blank, open disposable copy
  to loaded baseline revision `1`, expected baseline `Untitled project` with
  `240` parts, `20` groups, `1` clip and `22` normal maps, discard afterwards,
  source immutable,
- the refinement brief (90 cm vessel, shifted path, articulated sliding foils,
  illuminated bridge, improved titanium and stern readability, reduced
  redundant surfaces; Titanium is a visual reference only, never an input
  shortcut or exact pixel target; requested finish revision `9`, eight
  increments above the loaded baseline revision `1`),
- approved poses: `garden-view` at 512 square for frames `0, 64, 104, 152, 192`,
  with rail-travel evaluation across frames `0-192`,
- protected properties: 22 normal maps, loop closure, hatch details, cave
  composition and rail mounts,
- ordered stages and a blinded rubric over anonymized same-view sets with
  hidden run/build identity (`silhouette`, `separation`, `finish`,
  `animationReadability`, `preservation`).

Existing A/B/C identifiers, fixtures and reports are unchanged. The scenario
retains arms `A` ordinary compact, `B` staged single context and `C` isolated
specialists, and requires matched reports to use identical models, helper
build identity and identical budgets (all equal to the scenario budget).

### Harness setup, agent events and side channels

The hadal input records `harnessSetup` events separately from session agent
events. Setup events must carry `phase: "harness-setup"`; agent session events
default to `phase: "agent"`. The event recorder allowlists optional `phase`
(`harness-setup`, `agent`, `evaluator`, `manual`), `role`, `stageId`,
`sideChannel` and `manualIntervention` fields alongside existing fields, and
`summarizeEvents` reports `phases`, `sideChannels` and `manualInterventions`
only when those fields are recorded. Legacy events without these fields keep
their exact prior shape.

`SIDE_CHANNELS` covers `archive-unpack`, `filesystem-inspection`,
`external-script`, `python`, `node-script`, `external-geometry-verification`,
`unsolicited-export` and `other-external`. A side-channel event may omit `tool`
and is recorded as `tool: "side-channel"` with its sanitized kind.

Any agent-phase side-channel event fails the arm's native-only audit:
`nativeOnlyAudit.passed` and `nativeOnlyEligible` become `false`, counts and
disqualifying kinds are recorded, and `blindedScore` becomes
`{status: "disqualified", meanScore: null, verdicts: null,
nativeOnlyEligible: false}` even if a score was supplied. In particular, a
fixture containing an agent archive unpack cannot be scored native-only. Manual
interventions (existing `intervention` kinds or `manualIntervention: true`) are
recorded and counted separately; they are not silently treated as side channels
or discarded.

Incomplete telemetry is never converted to zero or inferred: missing session
token, cost, time, tool-byte, setup or role fields stay `null`/`unavailable`
and are listed in `missingTelemetry`, and missing approved frames are recorded
as missing rather than synthesized.

### Input provisioning check

`checkHadalInputProvisioning()` (and the CLI `--check-provisioning`) checks the
pinned archive path from the scenario and returns `verified`,
`unavailable` (`archive-absent`, no archive path echoed) or `altered-source`
(`source-digest-mismatch`). The CLI prints `input-provisioning`, archive
availability and expected/actual digests; it exits `0` only when verified.
Hadal inputs must carry an explicit `inputProvisioning` block: verified inputs
must match the scenario digest, altered or mismatched digests are rejected with
`source input digest mismatch`, and unavailable inputs produce an explicit
unavailable report whose arms cannot claim sessions, scores or results.

### Published simulated and unavailable files

- `scripts/benchmark/specialist-benchmark-hadal-fixture.json` — deterministic
  synthetic fixture with harness setup, per-role events/tokens, a manual
  intervention, missing cost telemetry for arm A, approved frame renders,
  protected audit and blinded verdicts.
- `scripts/benchmark/specialist-benchmark-hadal-simulated-report.json` — the
  clearly labelled simulated matched report (`synthetic: true`,
  `simulated: true`, `reportKind: "deterministic-fixture"`,
  `evidenceStatus: "synthetic-fixture"`, `attemptedRealCalls: 0`,
  `claimedWin: null`). All numbers, renders and verdicts are synthetic.
- `scripts/benchmark/specialist-benchmark-hadal-unavailable.json` — explicit
  unavailable input when the archive is absent; no arm is scored and no result
  is claimed.

Commands:

```sh
# Verify pinned archive availability and digest for the Hadal scenario
node scripts/benchmark/specialist-benchmark.mjs --check-provisioning

# Build the simulated matched Hadal report (no provider or model calls)
node scripts/benchmark/specialist-benchmark.mjs --example-hadal \
  --out scripts/benchmark/specialist-benchmark-hadal-simulated-report.json

# Validate any Hadal input offline or validate a written Hadal report
node scripts/benchmark/specialist-benchmark.mjs --hadal <input.json> [--out report.json]
node scripts/benchmark/specialist-benchmark.mjs --validate-report \
  scripts/benchmark/specialist-benchmark-hadal-simulated-report.json

# Also compares the Hadal simulated report and unavailable input
node scripts/benchmark/specialist-benchmark.mjs --check-fixtures

npx vitest run scripts/benchmark/specialist-benchmark.test.mjs \
  scripts/benchmark/event-recorder.test.mjs
```

### Hadal scenario limitations

- The published simulated report and fixture prove schema, blinded-rubric,
  provisioning, side-channel disqualification and missing-telemetry behavior
  only; they contain no live model evidence and measure no model ability.
- Native-only eligibility is an audit over recorded agent events; the recorder
  cannot observe unrecorded side channels and reports that limitation through
  setup/capture provenance instead of guessing.
- Archive provisioning verifies local content digest only; live host/model
  access, editor helper builds and independent vision review remain separate
  authorization and capture concerns (`lowpoly-modler-4m0.18`).
- Titanium stays a visual reference family; no exact pixel target or universal
  artistic score is defined.

## Hadal Garden live refinement runner (lowpoly-modler-4m0.18)

`scripts/benchmark/specialist-benchmark-live.mjs --hadal` extends the live
A/B/C capture path to the pinned Hadal Garden refinement scenario
(`scripts/benchmark/specialist-benchmark-hadal-scenario.json`) without changing
the existing blank-project kiosk defaults or report schema. The default kiosk
A/B/C path (`--brief`, blank `resetApp` launch, kiosk `liveEvaluation` report)
is unchanged when `--hadal` is absent; `--hadal` selects the Hadal path and
Hadal default evidence/report destinations.

### Supported contract

- **Provisioning and frozen identity:** validates the scenario, checks
  `checkHadalInputProvisioning()` (pinned archive SHA-256
  `ba8b7a32fb21a037a5b82a999220d35cd7564f02f6ce594a6f214572a5aab77d`),
  probes the release compact helper identity/catalog/binary and expects the
  frozen model `opencode-go/deepseek-v4.1-flash`, OpenCode host identity, and
  exact scenario budget (`maxCalls 120`, `maxWallMs 900000`, null token/request
  caps) on every arm. Current expected helper identity: profile `release`,
  catalogProfile `compact`, buildId `d481a18341690ae2`, catalogFingerprint
  `fbd74137e733888e`, toolCount `21`, toolsListWireBytes `65799`, binary
  SHA-256 `9250051e3ef804ec7e190d15c5f5f66d027d1016fa30f096fb86409227d32309`
  (CLI overrides `--expected-build-id`, `--expected-fingerprint`,
  `--expected-binary-sha256` remain available). No credential values or local
  paths are read into or written to report output.
- **Reset adapter, fresh versus loaded revision and source immutability:**
  the release app printed without `--wdio-test-build` still exposes
  `open_project` only as a pending native file-picker request and returns the
  existing typed gap `reset-open-scripted-path-unavailable`. With
  `--wdio-test-build <dir>` the runner provisions an isolated disposable test
  host bundle under `<scratchRoot>/isolated-wdio-host/Lowpoly Modler.app` from
  the fresh build directory's `lowpoly-modler` and `modler-mcp`, verifies both
  binaries are executable and that `lowpoly-modler` contains the
  `LOWPOLY_WDIO_OPEN_PATH` scripted-open marker, and writes a self-contained
  in-repo `Info.plist` (no private paths). An invalid or missing build returns
  the typed capability gap `wdio-test-build-invalid`
  (`capability: "isolated-wdio-test-host"`). Each arm launches its own isolated
  host with a fresh `CFFIXED_USER_HOME`/`HOME`, `LOWPOLY_WDIO_FILE_MODE=success`,
  `LOWPOLY_WDIO_OPEN_PATH=<staged copyPath>`, `LOWPOLY_WDIO_SAVE_PATH=<scratch
  run path>` and a private short `MODLER_SCENE_SOCKET` path (<=100 bytes,
  owner-only, cleaned up); helper clients and model turn processes use the same
  socket override, and only the tracked isolated host process is terminated on
  cleanup—never the user's default socket, app data or processes. The runner
  waits boundedly for a fresh summary and requires revision `0` with 0 parts,
  0 groups and 0 clips, calls `open_project {baseRevision: 0}` (pending
  `requestId` required) and polls boundedly (80 attempts, 250 ms interval,
  30 s cap). A typed `project-replaced` during polling reacquires
  `inspect_scene` summary in the same helper session and continues polling the
  same `requestId`; terminal must be `opened`. `stale-revision`,
  `invalid-arguments`, `stale`, `confirmation-required`, `failed` and timeout
  errors are preserved without retry or replay. After opening, a fresh summary
  must match the opened generation/revision (`revision 1`,
  `savedRevision 1`, `dirty false`, changed generation, `Untitled project`,
  240 parts, 20 groups, 1 clip) and the copy file basename/digest must still
  match the pinned source. Setup events are sanitized `phase: "harness-setup"`
  `open_project`/poll/`inspect_scene` records (including `project-replaced`
  reacquire). Typed failures distinguish `reset-revision-mismatch` (fresh or
  loaded revision mismatch), `reset-not-archive-copy` (blank/mismatched copy),
  `reset-scene-identity-mismatch` (wrong project name/counts) and
  `reset-transition-mismatch` (generation, outcome, dirty, saved revision,
  copy identity or malformed transition), while stale/wrong-project rejection
  is preserved. The disposable copy is discarded after each arm and the source
  digest re-verified; source digest drift is fatal rather than retried.
- **Exact matched baseline across arms:** after opening, each arm's baseline
  receipt is digested excluding `capturedAt`, covering revision, projectName,
  generation, summary counts, all normal-map sheet digests, clip and
  protected subsets, plus source and copied file SHA-256 values and transition
  facts. Available arms must share the same stable baseline identity; a
  mismatched arm fails with `baseline-identity-mismatch` and is recorded as
  unavailable (never a report winner). Identities are recorded under
  `runs/<runId>/run.json` and arm input as `baselineIdentity` and summarized in
  `baseline-identities.json` (`exactMatch`, per-run digest/identity, mismatch
  status).
- **Matched arms and stages:** A ordinary compact uses one fresh primary
  context with the deliverable prompt only; B guided single context uses the
  trusted guided config (no top-level role) and guided stage prompt; C runs
  six fresh role-configured contexts sequentially (director → blockout →
  geometry → surface → animation → fresh read-only independent reviewer,
  one writer at a time, distinct stage sessions, reviewer sibling context).
  Each A/B context uses its own custom OpenCode primary agent limited by
  `permissions` to `lowpoly_modler_*` (deny `*`), never the built-in `build`
  agent, so host shell/read/edit tools are unavailable; the same shared
  operational system note (budget, revision-9 eight-commit accounting,
  native-only rules, protected geometry and render/motion argument discipline)
  is attached to every arm's custom agent without changing A's deliverable
  user prompt (A still receives the pinned brief verbatim; B appends guided
  stage instructions and C appends role prompts). Every guided/role
  helper config carries a strict version 1 `ModelingBrief` (`userIntent`,
  `units`, `palette`, `stage`, `objective`, `protectedLandmarks` from the
  protected properties, `stableIds`, `approvedCheckpoints`, `viewReferences`
  for `garden-view` and the loaded baseline), validated at startup by the real
  helper. Each OpenCode turn runs with an isolated config home
  (`XDG_CONFIG_HOME` under the arm scratch), explicit `OPENCODE_CONFIG`,
  project-config discovery disabled and Claude instruction discovery disabled,
  while inheriting only the user's configured provider authentication and the
  arm's isolated helper socket. The default scratch root is OS temp; pass an
  isolated scratch root outside the checkout so repository `AGENTS.md`/
  `opencode.json` files cannot be discovered. Stage baselines start at the
  `opened` loaded baseline revision `1` (never `0`), stay continuous through
  each stage and end at the final evaluator revision; requested finish revision
  is `9` (eight increments above the loaded baseline). The guided and staged
  prompts require eight meaningful `apply_edits` batches (geometry: 90 cm
  vessel scale + scoped redundant-surface simplification; surface: bridge
  emissive illumination + titanium hull + stern readability; animation: vessel
  scale keys + shifted vessel path + articulated sliding foils), targeted
  command-reference lookups instead of broad index paging, scoped summary/
  keys/clips/surface reads, explicit `dslVersion`/chained `baseRevision` pins,
  and protected-node exclusions; prompts keep Titanium reference-only,
  preserve the 22 normal maps, loop, hatch details, cave composition and rail
  mounts, and record prompt hashes. OpenCode's per-agent `steps` is not used;
  the harness enforces the call budget and assigns the six isolated contexts
  fixed additive call quotas (`director 5, blockout 13, geometry 22, surface
  24, animation 22, reviewer 34`, sum 120) so an early context cannot consume
  the whole arm budget.
- **Native receipts:** after each arm the trusted evaluator reads
  `inspect_scene` summary/parts/groups/clips, lighting, paged materials,
  paged `surface-analysis` with `includeSheetEvidence`, bounded
  `motion-analysis` rail travel over frames `0–192` (default object range
  `{start:0,end:192,step:16}` = 13 poses so the 11,402-vertex vessel subtree
  fits the 250,000-vertex sample budget; a vertex/pose-budget partial result
  retries at a coarser step and stays `unavailable` if still truncated), a
  single-frame `motion-analysis` world-bounds receipt for the 90 cm vessel
  length check, and renders the approved `garden-view` saved camera at 512
  square for frames `0, 64, 104, 152, 192`. Each arm also captures the same
  five baseline renders at revision `1` under its run evidence; the scorer
  uses the first run's set as a shared anonymized `reference/` folder (never
  exposing run identity) while camera arguments and scene identity stay pinned
  across arms. Baseline/final receipts
  compare all 22 normal-map digests, clip loop closure, hatch details,
  cave composition (non-vessel groups/parts; the vessel subtree is selected by
  group id/name without matching the `ABYSS / Nereid 07` ancestor label),
  and rail mounts; empty baseline subsets reject as
  `baseline-protected-receipt-incomplete` instead of vacuously passing or
  failing. Per-arm `goalVerification` records the measured baseline/final/
  target longest-axis length with 0.02 m tolerance and native lighting/
  material changes (lighting digest or emissive count/face-count/strength
  increase); missing frames/length/lighting/travel remain explicit missing
  telemetry rather than synthesized values. Agent-phase host tools (`read`,
  `bash`, `python`, etc.) are classified into `SIDE_CHANNELS` events and
  disqualify native-only scoring. Truncated JSONL logs are recorded as
  `logIntegrity.status: "truncated"` and never converted to zero tokens.
- **Blinded rubric and report:** frames are copied to opaque randomized
  `unit-*` folders with a rubric stripped of run/build identity and a shared
  anonymized `reference/` baseline frame set. The deterministic pixel rubric
  now measures coverage/framing, edge-touching, silhouette edge contrast,
  wide/quantized color counts, bright/cyan highlight counts, mean luminance,
  frame-to-frame change, loop-frame delta and per-frame change from the
  baseline reference; unchanged frames cannot pass as refined (the finish
  criterion requires a measured visible change and a finish signal, while
  animation requires at least three distinct poses and matching loop frames).
  Per-unit sanitized observed metrics (measured/required frames, distinct frame
  hashes, max quantized colors, baseline-reference availability, mean change
  from baseline, mean/baseline edge contrast, luminance, bright/cyan/wide-color
  counts, max non-loop and loop frame deltas, loop closure and
  visible/meaningful refinement flags) are persisted in the anonymized blind
  directory `scores.json` (`unitId -> {status, verdicts, observed}` with no run
  ids, paths or secrets) and on each run arm's `blindedScore.observed`; the
  input/report builder validates every field/type when present, nullable
  metrics stay real unknowns, and `missingTelemetry` is not altered. The run
  reconciliation compares the blind `preservation` verdict with the objective
  protected audit and finish revision match, listing `conflicts` instead of
  overwriting either. This is still a deterministic image-metric heuristic, not
  a vision-capable reviewer or universal artistic score. The runner emits
  `specialist-benchmark-hadal-model-run` input through `buildHadalReport` /
  `validateHadalReport`; failed arms stay explicit `unavailable` entries (no
  sessions, tokens, scores or claimed result), usable arms keep
  `partial-real-evidence`, and no winner is claimed.
- **Failure handling and budget accounting:** capability gaps
  (`reset-open-scripted-path-unavailable`, `helper-identity-drift`,
  `compact-catalog-drift`, etc.) are written to `capability-gap.json` and stop
  the run before any provider call; interrupted grants and failed arms become
  unavailable arm records; an unavailable pinned archive emits the explicit
  unavailable model-run report. Call-budget stops are reported as
  `finish.status: "budget-exceeded"` separately from `"timeout"` (900 s wall
  cap); the turn kills when the counted tool stream reaches the limit instead
  of after exceeding it, and per-context C quotas record
  `contextBudgetTruncated` when a stage, not the arm, hit its cap. `--skip-blinded`
  is rejected in Hadal mode because the report schema requires blinded
  verdicts for available arms.

### Exact live command and isolated test-host route

```sh
# Fresh release WDIO test build from the repository build command
npm run desktop:test:build

node scripts/benchmark/specialist-benchmark-live.mjs \
  --hadal \
  --wdio-test-build src-tauri/target/wdio/release \
  --sequence A,B,C \
  --evidence-dir evidence/lowpoly-modler-4m0.18/live \
  --report-out evidence/lowpoly-modler-4m0.18/hadal-live-report.json
```

The `--wdio-test-build` directory must contain executable `lowpoly-modler`
(with the `LOWPOLY_WDIO_OPEN_PATH` marker) and `modler-mcp`. The runner copies
them into an isolated disposable host under `<scratchRoot>/isolated-wdio-host`,
launches one isolated host per arm with isolated home/socket variables, runs
the supported scripted `open_project` route through the pending/poll/
`project-replaced` reacquire transition and cleans up host process, socket and
bundle afterwards. The production/release app bundle remains unchanged: without
`--wdio-test-build`, running against a release app path still returns the typed
gap `reset-open-scripted-path-unavailable` from `capabilities()` and writes
`capability-gap.json` instead of reusing the blank kiosk reset. No live matched
Hadal arms were run in this repository check; the isolated reset route is
verified by a real isolated reset test when the WDIO test build binaries exist,
while model arms remain separately subject to configured model/time access.

### Local fake-host tests

`scripts/benchmark/specialist-benchmark-live.test.mjs` covers disposable copy
staging/source immutability, altered source rejection, fresh-revision `0` to
loaded-baseline revision `1` transition and expected-baseline validation,
blank-reset rejection, wrong-project/wrong-count rejection, generation/dirty/
savedRevision/malformed-transition rejection, stale and timeout open errors
preserved without retries, mismatched baseline identity (`baseline-identity-
mismatch`) with `baseline-identities.json`, capability/helper-drift and
missing/invalid `--wdio-test-build` gaps with no report, matched three-arm
report emission and validation through the fake host (stages starting at
revision `1`, finish `9`), host cleanup hooks, interrupted-grant and failed-arm
unavailable records, truncated-log telemetry (no fabricated tokens), agent
side-channel disqualification, changed protected normal-map audit honesty,
unchanged and intentionally changed cave-composition controls (including the
real `ABYSS / Nereid 07` ancestor label), bounded rail-travel frame requests
and vertex-budget fallback, unchanged-goal (90 cm and bridge-lighting) negative
controls, budget-stop status mapping and C context quota sum, anonymized
scoring with missing frames and non-pass unchanged controls, changed-frame
baseline-reference positive and loop-broken negative rubric fixtures (persisted
observed metrics in report arm `blindedScore.observed` and blind `scores.json`,
no run ids), and
unavailable-archive report emission, strict Hadal `ModelingBrief` construction
and per-turn custom agent permission/isolation assertions (no built-in `build`
agent, `lowpoly_modler_*` only, isolated config environment). When the fresh WDIO test build binaries
exist at
`src-tauri/target/wdio/release/{lowpoly-modler,modler-mcp}`, a real isolated
reset test also stages a disposable copy, provisions the isolated host, runs
the real `open_project` route (fresh revision `0` blank → `project-replaced`
reacquire → `opened` revision `1` generation change → expected baseline
240/20/1 `Untitled project`), verifies source/copy immutability, cleans up the
tracked host/socket, and confirms the user default socket and storage paths
were not touched; the real release helper also validates the generated guided
and all six role host configurations at startup. The fake host never launches
OpenCode, the desktop app or real provider calls, and its generated report is
clearly marked `synthetic: false` because it tests the runner contract
only—not model quality.

```sh
npx vitest run scripts/benchmark/specialist-benchmark-live.test.mjs \
  scripts/benchmark/specialist-benchmark.test.mjs \
  scripts/benchmark/event-recorder.test.mjs
node scripts/benchmark/specialist-benchmark.mjs --check-fixtures
```

### Hadal matched attempt 3 (2026-12-20)

The three DeepSeek V4.1 Flash runs used the same starting scene, helper and
budgets. Each reached revision 9 with zero recorded side-channel events.
The archived report in `evidence/lowpoly-modler-4m0.18/attempt-3-2026-12-20/`
passed the report validator. All three runs preserved the 22 normal maps,
cave composition, hatch details, rail mounts and loop closure. All three
recorded increased emissive material counts.

| Mode | MCP calls | Failed calls | Agent time | Maximum sampled displacement |
| --- | ---: | ---: | ---: | ---: |
| A · ordinary compact | 61 | 6 | 600 s | 5.05 cm |
| B · guided | 59 | 3 | 664 s | 4.04 cm |
| C · isolated specialists | 70 | 4 | 621 s | 5.05 cm |

The archived length check failed in every arm. It measured the longest
world-axis extent of the rotated vessel at frame 0, from 0.900459 m to
0.810413 m. The native edits applied a uniform 0.9 scale to `nereid` and
all 13 vessel keys in every arm. Commit `73b63f1` changed the measurement
to the parent frame. A separate retry of A measured 1.00 m before and
0.90 m after. The retry stopped during B, so the original comparison
retains its failed checks. B and C lack a direct corrected measurement.

The deterministic pixel rubric gave all three runs full marks. The report
has 23 missing telemetry fields covering model versions and B's per-role
token, cost and time breakdowns. One run per mode supports descriptive
comparisons only.

An independent GPT-6 Luna review of the anonymized five-frame image sets was
unblinded only after review by matching all five PNG SHA-256 digests. Unit
`9ebdeac7f79f` (A) showed clear detail and more prominent motion, but sat
higher and reduced portal separation. Unit `495ab219262d` (B) stayed close to
the reference with a clear silhouette and separation, and restrained motion.
Unit `34e75595f1f2` (C) had a distinct gold triangular fin, altered silhouette
and placement, and visible motion. Cave appearance was visually preserved in
the sampled frames for all three sets. These are qualitative observations,
not an objective ranking; the motion receipt samples 13 poses at step 16 and
does not exhaustively review the animation.

### Hadal live runner limitations

- The default deterministic pixel rubric compares anonymized frames with the
  shared pinned baseline reference (edge contrast, palette/highlight counts,
  frame-to-frame motion, loop-frame delta and visible change from baseline);
  it still is a heuristic that does not prove artistic quality or replace an
  independent vision-capable reviewer, and no speed or winner claim is made.
  Its `preservation` verdict is a visual proxy only and is reconciled (not
  substituted) with the objective protected audit and finish-revision match.
- The 90 cm check samples the world-space bounds at frame 0 in the vessel's
  parent reference frame and converts them with the parent group world scale
  (longest axis, 0.02 m tolerance); it does not sample every animation frame
  and assumes no severe shear from nested non-uniform scaling. Bridge
  illumination is detected from changed native lighting or emissive material
  count/strength/faces rather than a semantic light meter.
- Native-only eligibility audits recorded agent events only; unrecorded side
  channels remain an explicit coverage limitation.
- The evaluator's protected-property comparison is a deterministic snapshot
  digest of the pinned archive's normal sheets, clip loop receipt and selected
  hatch/cave/rail-mount parts/groups; baseline subsets must be non-empty and it
  records `changed` honestly and never infers preservation for missing
  receipts.
- The production/release desktop picker is unchanged; scripted open is only
  available through the isolated `--wdio-test-build` test-host route documented
  above. Live matched arms still require configured authorized model access and
  host time, and no live model results are present in this repository.
