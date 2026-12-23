# Diagnosing uneven playback

The session established a subjective problem, not a measured cause. A 24 fps authored timebase does not imply a 24 Hz viewport. [The app](../../../../src/App.tsx) uses elapsed time in requestAnimationFrame. [Animation workspace](../../../../src/ui/animationWorkspace.ts) advances a fractional playhead. [The pose sampler](../../../../src/editor/animationPose.ts) interpolates poses. Abrupt resets, motion authored with few keys, CPU stalls and display cadence remain distinct hypotheses.

[Viewport](../../../../src/viewport/Viewport.tsx) already publishes an immutable receipt after rendering with Date.now(), counters and animation sample. [Receipt classifier](../../../../src/viewport/viewportFrameReceipt.ts), [tests](../../../../src/scripting/viewportStats.test.ts) and [MCP docs](../../../desktop-mcp.md) cover the last completed frame and explicit stale, transient, unavailable and context-lost states. A last-frame query cannot recover timing distribution. Epoch timestamps are also unsuitable for an interval clock.

```mermaid
flowchart LR
  A[Playing viewport] --> B[Completed frame]
  B --> C[Existing last receipt]
  B --> D[Proposed monotonic sample window]
  C --> E[Read-only inspection]
  D --> E
```

Reuse [viewport performance flow](../../../../test/desktop/dom/viewport-performance-flow.mjs) and [dense scene profile](../../../../src/viewport/denseSceneProfile.test.ts). Record hardware, browser, renderer, dimensions, DPR, clip, scene and build. Measure disabled and enabled overhead with equal scenarios. Keep synthetic timing tests separate from actual host evidence. The older Meridian benchmark (lowpoly-modler-l5j) used a different workload. A stalled desktop test host (lowpoly-modler-o8xz.14) is not evidence of a timing regression.

The proposed read should expose cadence and aggregate submission counts. It cannot measure GPU time or prove where a stall originated. Add stage-specific tracing only if the first report leaves actionable bottlenecks unresolved.
