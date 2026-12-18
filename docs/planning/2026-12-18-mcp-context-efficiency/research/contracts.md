# Where representation can change

```mermaid
flowchart LR
  E[Committed scene] --> Q[Scoped JSON inspection]
  Q --> S[Rust helper and size check]
  S --> T[JSON text]
  S --> V[Structured content]
  T --> H[MCP host]
  V --> H
  H --> P[Optional model context hook]
  P --> M[Model request]
  H --> A[Programmatic tools and paging]
```

## Stable contracts

[inspect_value](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L6362) enforces role and the [128 KiB inspection limit](../../../../src-tauri/crates/modler-scene-ipc/src/lib.rs#L31). [inspect_query](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L7003) accepts an empty object or exactly one query. [tool_result_with_text](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L7037) includes compact JSON text and structured data. The [negotiated MCP specification](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#structured-content) recommends JSON text alongside structured output. [Stdio tests](../../../../src-tauri/crates/modler-mcp/tests/stdio.rs) compare channels. [Benchmark clients](../../../../scripts/benchmark/deepseek-compact-capture.mjs#L290) consume structured values and parse text on fallback. Preserve both.

[Summary](../../../../src/scripting/liveEditorApi.ts#L1954), [parts and faces](../../../../src/scripting/liveEditorApi.ts#L3035) budget the sum of serialized row bytes before returning metadata. [Limits](../../../../src/scripting/editDsl.ts#L682) include 64 rows and 4,000 bytes with a first-row exception. Large rows, Unicode and object punctuation mean that is not a blanket cap on the whole reply. Preserve the exact scope, field projection, nextCursor and row order. Read generation only when present. [Changes](../../../desktop-mcp.md#full-and-detail-reads) already provides bounded refresh with generation and revision. A resync response, evicted history or replacement invalidates derived state. Use existing [read workflows](../../2026-12-11-mcp-efficiency/implementation/plan.md) and the [compact edit opt-in](../../../../src/scripting/editBatchDeclarations.ts#L7731). The latter adds a compact block to a successful result, so measure its actual cost.

[review_model](../../../../src-tauri/crates/modler-mcp/src/compact_review_model.rs#L7619) already produces a bounded text summary and possibly an image, with richer evidence in structuredContent. A generic conversion could expose extra information and erase the summary advantage. Exclude this and all errors, role denials, writes, images, resources and binary exports.

## Catalog and ACP

[Main](../../../../src-tauri/crates/modler-mcp/src/main.rs#L16) selects full or compact at startup. [Setup](../../../../src-tauri/src/mcp_setup.rs#L26) and [ACP](../../../../src-tauri/src/acp/mod.rs#L130) already separate external full and in-app compact. [Tests](../../../../src-tauri/crates/modler-mcp/tests/stdio.rs#L2929) pin 13 and 21 tools and wire sizes. The replay measured about 83,667 and 14,135 estimated tokens in raw tools arrays. Hosted deferred discovery can expose a different subset. A new result view must leave [catalog fingerprints](../../../../src-tauri/crates/modler-mcp/src/diagnose.rs#L1659) stable. Never advertise a result encoding as a different tool profile.

[ACP worker](../../../../src-tauri/src/acp/worker.rs#L618) installs [scene guidance](../../../../src-tauri/src/acp/scene-instructions.md) as a system prompt when supported. Otherwise it [adds the assistant-only text per turn](../../../../src-tauri/src/acp/worker.rs#L691). The file is 10,981 UTF-8 bytes, roughly 2,316 estimated tokens before framing. Test both capability branches, setup without scene access and [required guidance](../../../../src-tauri/tests/acp_scene_ticket.rs#L316). Provider caching, host retention and billing remain unknown. Keep essential safety and verification instructions present on every required turn.

## Backlog boundaries

Reuse lowpoly-modler-j0q for stale fixture expectations. Coordinate setup with lowpoly-modler-4m0.6, scoring with lowpoly-modler-4m0.17 and catalog comparisons with lowpoly-modler-dtw.19. Hierarchy/key filtering and surface analysis belong to lowpoly-modler-4m0.1 and lowpoly-modler-4m0.4. Only the extension studies require those query contracts.
