# Salt Widow implementation results

Run `npm run benchmark:salt-widow` for the paired authoring comparison, the documented MCP examples and the missing-host fallback. Run `LOWPOLY_STORM_CPU=1 npx vitest run src/viewport/viewportStormCpuFallback.benchmark.test.ts` to reproduce the seven CPU cases. The separate browser harness is `npm run desktop:test:viewport-storm`. All three use disposable generated data. [Editor and agent recipes](workflows.md) cover the live workflow.

## Measured authoring costs

One Darwin arm64 run on Node 26.0.0. Each pair used identical generated inputs and the same editor code. Cold means the first execution after module initialization. Repeat uses a fresh session in the same process. Time excludes fixture preparation, transport and undo. Motion includes request serialization. Compare within each domain only. Size is the sum of UTF-8 JSON editor request envelopes. Machine-readable report (`evidence/lowpoly-modler-f9o3.8/salt-widow-independent-benchmark.json`) records fixture and source digests, retained sizes and unavailable measurements.

| Fixture | Method | Commands | Request bytes | Undo steps | First / repeat ms |
| --- | --- | ---: | ---: | ---: | ---: |
| 12 tracks | Explicit keys | 275 | 39,822 | 2 | 5.76 / 2.11 |
| 12 tracks | Repeat and exceptions | 155 | 22,320 | 1 | 1.79 / 1.01 |
| 129 tracks | Explicit keys | 13,220 | 2,001,085 | 52 | 530.77 / 508.52 |
| 129 tracks | Repeat and exceptions | 222 | 33,050 | 1 | 10.24 / 10.93 |
| 321 faces | Explicit face ids | 48 | 7,857 | 1 | 9.25 / 6.22 |
| 321 faces | Exact palette | 2 | 4,473 | 1 | 1.71 / 1.41 |
| 5,141 faces | Explicit face ids | 48 | 66,763 | 1 | 194.58 / 194.22 |
| 5,141 faces | Exact palette | 2 | 4,473 | 1 | 11.03 / 9.65 |

Prefer repeat for long closed local motion. Both large paths retain 13,219 editable keys. The new path reduced command count by 98.3% and the 52 transactions became one. The independent parity test checks each full frame, six half frames near seams and a separate 161-key camera. Its generated positions differ from this benchmark, so JSON sizes differ from the [retention study](../research/retained-clips.md). None of these request sizes is an MCP wire capture.

Use palette remapping for solid cloth. Both large methods changed exactly 4,360 faces and preserved 781 trim faces. The explicit baseline uses 48 ordinary recolor-faces commands with face ids grouped by original color. The new path uses two part selectors. Relative gain and offset build the same simultaneous lookup table.

## Playback evidence and limits

The storm fixture (`evidence/lowpoly-modler-f9o3.5/viewport-storm-cpu-fallback.json`) measured 300 pose applications per case after 30 warmups. The 144-track case measured 0.1334 ms median and 0.1781 ms p95. This excludes track sampling, drawing, GPU work and screen presentation. Collect actual completed-frame intervals before attributing uneven motion to animation sampling or geometry. See the [water study](../research/bounded-water-and-storm-effects.md).

The browser attempt (`evidence/lowpoly-modler-f9o3.5/viewport-storm-browser-attempt.json`) recorded a localhost bind denial and standalone Chrome termination. Desktop UI, host cadence, submissions and visual comparisons remain unverified under lowpoly-modler-2k97. The historical context replay helper also failed its pinned binary check in this workspace. No helper baseline was replaced. The native benchmark runs independently of that helper.
