# Recovery, save and transport

[CPU probe](cpu-probe.mjs) and [raw results with fixture hashes](baseline.txt) record the planning rerun on an Apple M3 Pro, Node 26.0.0. Run from the repository root with installed dependencies.

```sh
node docs/planning/2026-12-18-editor-performance/research/cpu-probe.mjs groups scene recovery cachedRecovery bakeComparison
```

The two speculative variants rewrite source in memory for this revision. Retire those comparisons when the source changes. Implement regression tests against public interfaces. The probe omits React, localStorage writes, WebGL, Tauri and worker startup. The original browser harness could not listen on localhost in the sandbox. Keep hardware observations separate.

| Five warm runs, median ms | Full snapshot | Reuse saved archive on edit | Reuse both on selection | Clone current document |
| --- | ---: | ---: | ---: | ---: |
| Hadal Garden | 717.6 | 349.8 | 6.3 | 53.6 |
| Meridian Colony | 1036.7 | 500.0 | 6.5 | 69.9 |

The control repeats one renamed document. The cached test changes one name per edit and then changes selection. It compares cached strings and checks that the two names restore. These timings justify testing reuse. They do not cover correctness under races or real worker delivery. Structured clone is a cost indicator, not a direct measurement of postMessage.

```mermaid
flowchart LR
  E[Committed edit or selection] --> T[400 ms timer]
  T --> A[Current archive]
  T --> B[Saved archive]
  A --> R[Base64 and checksum]
  B --> R
  R --> S[Bounded localStorage payload]
  U[Unload] --> A
  U --> B
```

- [App scheduling](../../../../src/App.tsx#L1374) skips previews, watches selection, and flushes at pagehide and beforeunload. [Session commit](../../../../src/editor/session.ts#L283) may publish the preview object again. A committed revision can change even when React sees the same reference. Test an already-dirty project and a second gesture without changing selection. Listen for commit and lifecycle changes explicitly.
- [Recovery v1](../../../../src/editor/unsavedRecovery.ts#L185) stores two archives, selection, saved revision, generations and a checksum. The bound is 3,500,000 characters. Garden and Colony used 3,164,307 and 3,281,707. Reusing bytes leaves that limit intact. Storage refusal, expiry and corrupt entries already have explicit behavior.
- [Archive encoding](../../../../src/storage/projectArchive.ts#L67) validates and serializes a manifest, encodes PNGs and zips synchronously. [Opening](../../../../src/ui/projectFile.ts#L87) already uses a [decode worker](../../../../src/storage/projectArchiveWorker.ts#L157). Reuse its termination and error patterns. Transferring live texture buffers would corrupt undo history. The UI and MCP [save lifecycle](../../../../src/editor/projectLifecycle.ts#L338) pins one document and revision. [MCP snapshot](../../../../src/scripting/liveEditorApi.ts#L28812) has its own encoder and externally visible Base64 contract.
- [Desktop project I/O](../../../../src/desktop/projectIo.ts#L89) converts bytes to number arrays. [Rust](../../../../src-tauri/src/files.rs#L165) owns dialogs, destination state and atomic staging. [Tauri raw requests](https://v2.tauri.app/develop/calling-rust/#accessing-raw-request) allow a typed binary request body. Keep paths inside Rust and benchmark end to end before expanding to other commands.
