# Matched DeepSeek compact-build evaluation

`scripts/benchmark/deepseek-compact-build-brief.json` defines one focused
multi-turn library task for comparing the prior 20-tool compact helper with the
updated 21-tool compact helper under the same host, model variant, prompts,
budget, starting scene, fixed views and review rubric. It does not duplicate
the Terra full-versus-compact matrix tracked by `lowpoly-modler-dtw.19`.

## Brief and matched arms

The matching rules are fixed in the brief:

- **Fresh disposable project:** every run launches a fresh blank
  `Untitled project` at revision `0`; the evaluation never opens or saves a
  personal project. The bundled app's unsaved-recovery key is cleared before
  each launch so the previous run's dirty scene cannot restore; the final run's
  scene is left untouched.
- **Two turns in one OpenCode session:** turn 1 builds the kiosk with required
  stored ids (`base`, `enclosure`, `front-panel`, `window`, `side-panel`,
  `indicator`, `window-cover`), one procedural `style_parts` detail task
  (`vent`, `outputGroupId: "side-vent"`, `idPrefix: "vent"`, seed `7`,
  density `0.05`, `maxCount: 1`, scale `0.55`), mapped paint on the front panel
  and a committed `indicator-clip` 24-frame loop. The turn-1 shutter deliberately
  covers the window. Turn 2 is the scripted correction request: relocate
  `window-cover` below the window while preserving the window, paint,
  `side-vent` detail and `indicator-clip` animation.
- **Fixed view targets:** `front`, `three-quarter` and `right`, with camera
  projection, yaw, tilt, zoom and padding recorded per view. Evaluator renders
  use the same targets at `512 × 512` on a neutral `#f5f5f5` background.
- **Requested finish revision:** `10`. The report records actual revision,
  whether it matched, and the revision the model reported separately.
- **Budget:** at most 120 public MCP calls and 15 minutes per run across both
  turns.
- **Arms:** `prior-compact` (build `e64b22acee1ce0ce`, catalog
  `f2dec2ae048bd4ab`, 20 tools, 42,804 wire bytes, binary SHA-256
  `47a894d6…`) and `updated-compact` (build `233110c79ab64148`, catalog
  `01c49a8bbb3301d2`, 21 tools, 57,435 wire bytes, binary SHA-256 `6d1a76de…`).
  Helper identity is re-probed for every run and mismatches reject the report.

## Live capture and report

`deepseek-compact-capture.mjs` resets the app, launches one real
`opencode run` per turn on `opencode-go/deepseek-v4.1-flash` (default variant,
agent `build`), records stdout JSONL and sanitized session-export usage, then
stops the model helper and inspects the final scene through the public bundled
helper. The model session boundary is only the public compact MCP tools.

The report `scripts/benchmark/deepseek-compact-build-report.json` keeps:

- per-run model/host/editor/helper identity (helper build id, catalog
  fingerprint, probe status, tool count and wire bytes, binary SHA-256; editor
  app binary SHA-256, bundle version/identifier and git head; host OpenCode
  version; model provider/id/variant; prompt hashes);
- every real public MCP call with tool name, input, output, input/output byte
  sizes, output SHA-256, error code, status, elapsed/offset milliseconds and
  `retryOf` links; retry counts use repeated tool+canonical input after a prior
  failed call in the same run; non-MCP host tool calls are listed separately
  and excluded from call metrics;
- scripted user correction requests with the correction prompt hash and calls
  after the correction turn;
- session token counts and provider-reported cost (zero is measured; missing
  cost stays null);
- fixed-view render evidence hashes and dimensions, target visibility checks
  from the updated helper's `review_model` visibility pass, paint faces with
  mapped/painted counts, clip existence/loop/end frame/keys/targets and sampled
  key-pose and render hashes, and procedural detail group/part extents;
- blinded visual scoring and the rubric verdicts;
- explicit `missingTelemetry` entries for anything not measured.

The deterministic fixture pair
(`deepseek-compact-build-fixture.json` and
`deepseek-compact-build-sample-report.json`) is always marked
`reportKind: "deterministic-fixture"`, `synthetic: true`,
`evidenceStatus: "synthetic-fixture"` and `attemptedRealCalls: 0`. It is never
model performance; a real report additionally requires live capture provenance
covering every run session. `validateReport` rejects synthetic/real relabelling,
helper drift, missing correction turns, hidden paths/secrets and missing live
capture provenance.

## Blinded visual scoring

`deepseek-compact-blinded.mjs` runs after capture as a separate process on
randomly named `unit-*` folders containing only the fixed-view PNGs and a rubric
copy with no model, arm, build or run identity. It decodes the PNGs and applies
the fixed four-criterion pixel rubric (framing, blue-grey panel plus lighter
marking pixels, cyan window pixels in front and three-quarter views, and
feature-family completeness). The capture script joins the opaque unit ids to
runs only after scoring. No separate vision-capable reviewer model was
configured or verified, so the report records
`vision-reviewer:unavailable` in missing telemetry rather than claiming a
vision model score.

## Published sample (live capture)

Current committed report: one matched live run per arm (sample size 1/arm, no
repeated cells; results are descriptive, not a win claim):

| Run | Calls | Failures | Retries | Output bytes | Actual rev | Window visible | Paint | Clip | Blinded score |
| --- | ---: | ---: | ---: | ---: | ---: | --- | --- | --- | ---: |
| `prior-compact-r1` | 111 | 23 | 8 | 180,655 | 11 | yes (front + three-quarter) | preserved | preserved | 1.0 |
| `updated-compact-r1` | 52 | 1 | 0 | 97,666 | 12 | yes (front + three-quarter) | preserved | preserved | 1.0 |

Both runs completed their two turns and produced all required ids, the
procedural `side-vent` group (vent plate plus three louvers), mapped paint on
`front-panel`, `indicator-clip` keys with changing poses, and visible corrected
windows. Neither hit the requested finish revision `10`; the prior run ended at
`11` (reported `10`) and the updated run ended at `12` (reported `11`). The
updated helper used fewer calls, failures, retries and output bytes in this
sample but took longer wall time; the blinded pixel rubric scored both 1.0, so
it does not distinguish their visual quality at this sample size. Tokens and
provider cost were recorded (cost reported as 0), model provider version and a
separate vision reviewer were unavailable and remain in `missingTelemetry`.

## Commands

```sh
# Deterministic fixture (never model performance)
node scripts/benchmark/deepseek-compact-build.mjs --example \
  --out scripts/benchmark/deepseek-compact-build-sample-report.json
node scripts/benchmark/deepseek-compact-build.mjs --check-fixtures
node scripts/benchmark/deepseek-compact-build.mjs \
  --validate-report scripts/benchmark/deepseek-compact-build-report.json
npx vitest run scripts/benchmark/deepseek-compact-build.test.mjs

# Live matched capture (helper/app paths are runtime arguments; not stored in the report)
node scripts/benchmark/deepseek-compact-capture.mjs \
  --app "/path/to/Lowpoly Modler.app" \
  --prior-helper "/path/to/prior/modler-mcp" \
  --updated-helper "/path/to/Lowpoly Modler.app/Contents/MacOS/modler-mcp" \
  --arms prior-compact,updated-compact --repeats 1 \
  --evidence-dir evidence/lowpoly-modler-2uz.11 \
  --report-out scripts/benchmark/deepseek-compact-build-report.json
```

Raw session JSONL, renders, blinded copies/scores and captured documents stay
under the ignored `evidence/lowpoly-modler-2uz.11/` directory; committed
reports contain hashes and sanitized call records, not developer paths.
