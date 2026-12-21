# OpenCode opt-in context adapter (C6)

Separate, **disabled by default**, opt-in integration that packages the C5
guarded TOON adapter for a verified OpenCode V2 session-context hook. It lives
under `integrations/opencode-context/`, outside automatic OpenCode plugin
discovery (no `.opencode/plugin` path). It does not modify Modler's MCP helper,
stdio traffic, stored history or `structuredContent` on the server result.

## Qualification status

**No real host currently qualifies; production stays off.**

OpenCode v2.5.1 (`session.hook("context")`) mutates session-wide request
messages with provider filtering only; it does not expose an isolated
per-MCP-result context copy with trusted server identity and originating
tool-call/result provenance. Its outgoing channel, catalog and history
visibility remain explicitly `unknown` (`observationLayer: provider-unknown`,
`evidenceSource: unavailable` in the C2 disposition, read-only local binary
inspection, zero provider calls).

### Support decision, 2026-12-20

**The historical OpenCode adapter remains disabled.** Successful `inspect_scene`
calls in both Modler MCP profiles now return one `# TOON 4.4` text document,
with no `structuredContent` or JSON fallback. Decode it with
`scripts/inspection-result.mjs`. JSON-RPC framing, other tools and error
results are unchanged. This server behavior does not enable the OpenCode
adapter; OpenCode v2.5.1 still has no qualified host context hook.

A small offline GPT-6 Luna trial used separate readers for JSON and TOON.
Each answered five questions correctly on the same three Hadal Garden
Titanium pages. The payloads measured 10,947 and 4,964 UTF-8 bytes
respectively. Provider input tokens, live modeling outcomes and end-to-end
latency remain unmeasured.

Revisit the decision after 30 matched pairs across Terra and a stronger
model on a verified host. For each model and client, require three repeats
per task, zero fidelity or authority failures, no additional wrong-target
edits, and no decline in task success or blinded quality. Median paired
provider input tokens must fall by at least 10% and p95 elapsed time may
rise by at most 5%.

The disposable profile check exercised enable, disable and removal using
the commands below. Disable restored pass-through while keeping the
manifest. Removal returned `installed: false`, `enabled: false` and
`approvedServerCount: 0`. Production stayed off throughout.

The only verified path is the disposable synthetic V2-hook host
(`synthetic-host.mjs`, `VERIFIED_HOST_QUALIFICATION`) used to prove enabled
and disabled behavior against the loopback local model sink. Unsupported,
malformed, incompatible or uncertain paths pass the original request through
byte-identically.

## Activation gates

The pure adapter (`adapter.mjs`) activates only when **all** hold:

1. Explicit config `{ enabled: true, approvedServers: [...] }` (default off).
2. Verified V2 session-context hook: `kind: "context"`, `hookVersion: "v2"`,
   `verified: true`, exact verified host qualification/version/capability,
   isolated request support `supported`.
3. Continuation stage (`firstContinuation` or `subsequentTurn`) with matching
   `generation` and no cancellation; compaction/generate/title/retry hooks are
   skipped.
4. Trusted server identity present in `approvedServers` and matching the
   hook's server name/version/identity.
5. Matched originating successful `inspect_scene` assistant `tool_call` and
   provenance-matched `tool_result` (server identity + `toolCallId` +
   `originRequestId`) with exact eligibility.
6. One text channel only, JSON canonical inspection page (`summary`, `parts`
   or `faces`), equivalent `structuredContent` when present, and a C5
   `replace` decision (strict round-trip, color inverse and size guard).

On replacement, only the eligible underlying tool result in the disposable
outgoing request copy is changed: its text becomes the single labeled TOON
4.4 block (or RGBA-labeled face block) and its duplicate `structuredContent`
representation is removed from that outgoing copy. Other clients, roles,
images, errors, writes, tool arguments, permissions, tool-call IDs, other
servers, lookalike calls and all non-eligible blocks remain untouched. The
original request object, stored transcript, stored structured content and
server stdio result are never mutated. Repeated callbacks are idempotent.

## Manual enable, status, disable and removal

Always pass an explicit profile directory. Paths inside `.opencode/plugin(s)`
and the user's `~/.config` tree are refused. No files are written at import or
by default.

```sh
# Status (no state file means disabled)
node integrations/opencode-context/cli.mjs status --profile ./my-isolated-profile

# Explicit manual enable for one trusted server identity
node integrations/opencode-context/cli.mjs enable \
  --profile ./my-isolated-profile \
  --server lowpoly_modler:compact-fixture-1:<server-identity-sha256>

# Disable while keeping the manifest
node integrations/opencode-context/cli.mjs disable --profile ./my-isolated-profile

# Remove the manifest entirely (idempotent)
node integrations/opencode-context/cli.mjs remove --profile ./my-isolated-profile
```

Status reports `production: "off"`, `opencode.version: "2.5.1"`,
`opencode.status: "unsupported"`, `qualifiedRealHosts: []` and still shows the
explicit `enabled` flag from the manual manifest. Removing the adapter restores
ordinary JSON because the adapter is an explicit opt-in manifest only.

## Reproducible unsupported report

The deterministic report for OpenCode v2.5.1 lives at
`integrations/opencode-context/opencode-2.5.1-unsupported-report.json` and is
generated and verified with:

```sh
node integrations/opencode-context/cli.mjs report \
  --version 2.5.1 \
  --out integrations/opencode-context/opencode-2.5.1-unsupported-report.json

# Verify byte-identical reproduction (read-only)
node integrations/opencode-context/cli.mjs report \
  --version 2.5.1 \
  --out integrations/opencode-context/opencode-2.5.1-unsupported-report.json \
  --check
```

The report records zero provider calls, no user-config changes, no live
project writes, production off, an empty qualified real host list and the C2
v2.5.1 capability row (`observationLayer: provider-unknown`). It contains no
prompts, payloads, private paths or secrets.

## Demo and sanitized evidence

```sh
node integrations/opencode-context/cli.mjs demo \
  --profile ./my-isolated-profile \
  --out integrations/opencode-context/sample-sanitized-evidence.json
```

The demo toggles an isolated profile, runs off/on/repeated-history/disabled
steps for a painted face page with a cursor through the loopback sink, and
verifies canonical transcript/stdout digests are untouched. Committed sample
evidence is `integrations/opencode-context/sample-sanitized-evidence.json`
(sanitized aggregate counts/decisions only).

## Tests

Tests use the native Vitest runner, are colocated under
`integrations/opencode-context/`, and use the loopback local sink from
`scripts/benchmark/local-model-sink.mjs`. They make zero provider calls and
never write user config. Because the repository root Vitest include only lists
`src/**/*.test.ts` and `scripts/**/*.test.mjs`, run this package with its local
config:

```sh
npx vitest run --config integrations/opencode-context/vitest.config.mjs
```

Related existing C5/C2 suites can be run separately:

```sh
npx vitest run scripts/benchmark/toon-adapter.test.mjs \
  scripts/benchmark/toon-replay.test.mjs \
  scripts/benchmark/host-visibility.test.mjs \
  scripts/benchmark/event-recorder.test.mjs
```
