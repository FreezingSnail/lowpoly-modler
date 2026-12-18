# Replay and format costs

## Evidence and limits

The source review used three checked-in projects, Node 26.0.0 and the debug Rust helper with the fixture transport. The planning run re-counted the saved 60 stdio results, tried explicit format labels, checked the projected colors and measured the ACP guidance separately. Only fixture results and counts were used. No provider requests or live project writes occurred.

| Input | SHA-256 |
| --- | --- |
| [Garden](../../../../example/hadal-garden/Hadal-Garden.lowpoly) | `ba8b7a32fb21a037a5b82a999220d35cd7564f02f6ce594a6f214572a5aab77d` |
| [Colony](../../2026-12-13-meridian-viewport-performance/research/meridian-colony.lowpoly) | `729141761263f77237eadf614e609119c01967786ccc990d90c90fb2b4a0a028` |
| [Abyss](../../../../example/nereid-abyss/Abyss.lowpoly) | `628a36411d4ae4842b29255598e1d2bd87ed140396b9b18ebcdd5587eac60b5e` |
| modler-mcp debug helper | `e2a5613621ae82fd41396a83fa87ae5554866588217832266e38f77218da2f79` |

## Reproduction recipe for C1

1. Decode each archive with [the project codec](../../../../src/storage/projectArchive.ts). Use a fresh EditorSession and createLiveEditorApi per project, no selection and no project name override. Pick the first part with the most faces in document order.
2. Call inspectDetails for summary, unscoped parts with fields name/parentGroupId, empty fields (IDs), name alone and name/position/rotation/scale/pivot. On the largest part request faces with paintable/textureId/materialId, then faces with baseColor, then one part with name/parentGroupId. Take up to three pages per query, copying nextCursor unchanged and stopping on null.
3. Replay the ordered query and result pairs as inspectScript entries in [FixtureTransport](../../../../src-tauri/crates/modler-mcp/src/lib.rs#L780), compact profile, protocol 2025-11-25. Compare parsed first text and structuredContent on each reply. Use the helper's emitted text as baseline. One transform page showed a last-digit floating-point difference between the editor fixture and Rust parsing. Compare candidates to the same post-helper value so the test isolates presentation.
4. Count only the candidate text with a pinned tokenizer. The original scratch counter reconstructed the [OpenAI o200k_base vocabulary](https://github.com/openai/tiktoken/blob/main/tiktoken_ext/openai_public.py) with SHA-256 `446a9538cb6c348e3516120d7c08b09f57c36495e2acfffe59a5bf8b0cfb1a2d` and used its segmentation and byte-pair rules. Replace the scratch prototype with supported pinned packages for reproducibility. Never assume a provider uses this encoding.

## Historical comparison

The earlier table experiment has been retired from implementation scope. Retain these aggregate measurements for provenance only.

| Slice | Pages | Rows | JSON | TOON direct | JSON table | TOON RGBA | Labeled table | Labeled TOON RGBA |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| summary | 5 | 91 | 4,349 | 2,811 | 2,565 | 2,811 | 2,595 | 2,906 |
| total | 60 | 2445 | 70,425 | 54,405 | 49,648 | 48,452 | 50,008 | 49,592 |
| Garden | 20 | 953 | 23,246 | 17,382 | 15,723 | 15,323 | 15,843 | 15,703 |
| parts | 9 | 366 | 9,871 | 7,287 | 7,426 | 7,287 | 7,480 | 7,458 |
| ids | 8 | 488 | 5,627 | 5,113 | 5,195 | 5,113 | 5,243 | 5,265 |
| names | 8 | 453 | 8,633 | 7,237 | 7,346 | 7,237 | 7,394 | 7,389 |
| transforms | 9 | 181 | 15,630 | 8,928 | 9,107 | 8,928 | 9,161 | 9,099 |
| faces | 9 | 366 | 12,036 | 5,964 | 7,074 | 5,964 | 7,128 | 6,135 |
| colors | 9 | 497 | 14,094 | 16,879 | 10,732 | 10,926 | 10,786 | 11,097 |
| single | 3 | 3 | 185 | 186 | 203 | 186 | 221 | 243 |
| Colony | 22 | 789 | 27,582 | 22,625 | 20,974 | 21,029 | 21,106 | 21,447 |
| Abyss | 18 | 703 | 19,597 | 14,398 | 12,951 | 12,100 | 13,059 | 12,442 |

The three project rows and the eight query rows each partition the same total. All counts are token estimates. An earlier simple table without flattened transforms cost 54,342 tokens. The table above uses fixed dotted transform columns and preserves color arrays. The direct TOON prototype follows the subset needed by these samples. Its decoder reproduced all 60 structured results. The RGBA variant changes baseColor to an ordered object with r, g, b and a fields and reverses that mapping for equality. The experiment did not use the official package or cover its full conformance suite.

The labeled trial added a top-level `"format":"table-v1"` to the table and the line `TOON 4.4 (baseColor fields r,g,b,a in RGBA order)` to the TOON representation. The latter includes the hint even on other queries. These are exploratory examples. Production codes and instructions must be measured as actually delivered.

**Implication.** The labeled TOON and table totals differ by only 416 tokens over 60 responses. TOON is strongest for repeated face metadata. Summary groups and colors favor the table. Direct TOON expanded RGBA rows by 19.8% because array-valued cells disable table mode under [TOON §9.3](https://github.com/toon-format/spec/blob/main/SPEC.md). A trial selecting the shortest UTF-8 candidate with a 64-byte and 10% floor picked TOON 57 times and left three singleton pages unchanged. It cost 49,534 estimated tokens. It missed the table advantage on summaries. Bytes alone are an unreliable ranking rule. Score policy on held-out data.

The original untagged envelope simulation retained structuredContent and only replaced text. It counted 450,960 bytes for JSON, 355,714 for direct TOON and 359,142 for tables using normalized JSON-RPC ID 1. A client-only projection leaves actual stdio traffic unchanged. These artificial wire totals do not establish session savings, cost, speed or quality.

## Selected experiment after the scope update

The planned comparison uses existing JSON and TOON only. In this second pass the prototype prefixed ordinary pages with `TOON 4.4` plus a newline, retaining the RGBA hint only for color projections. It compared UTF-8 lengths after the prefix and fell back to the original when a page had fewer than four rows or saved less than the greater of 64 bytes and 10%. This is a candidate filter, subject to independent testing. The prefix belongs to the presentation envelope. Strip it before strict decoding.

| Query | JSON tokens | TOON with label | Guarded result | Pages using TOON |
| --- | ---: | ---: | ---: | ---: |
| summary | 4349 | 2846 | 2846 | 5/5 |
| total | 70425 | 48980 | 48958 | 57/60 |
| parts | 9871 | 7350 | 7350 | 9/9 |
| ids | 5627 | 5169 | 5169 | 8/8 |
| names | 8633 | 7293 | 7293 | 8/8 |
| transforms | 15630 | 8991 | 8991 | 9/9 |
| faces | 12036 | 6027 | 6027 | 9/9 |
| colors | 14094 | 11097 | 11097 | 9/9 |
| single | 185 | 207 | 185 | 0/3 |

The guarded experiment saved 21,467 of 70,425 estimated result tokens (30.5%). The three singleton lookups stayed JSON. No chosen page grew in estimated tokens on this corpus. This is an in-sample result from a subset codec with a short illustrative header. Do not tune and validate on the same pages. Recheck with the pinned encoder, adversarial strings, realistic host framing and fresh projects. The actual client may serialize values differently.
