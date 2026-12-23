# Native two-step walk review

This disposable fixture and recipe check the first two steps of a 24 fps loop before secondary motion or surface polish. The fixture lives in `src/editor/characterWalkFixture.ts`; `createCharacterWalkFixture()` returns the clean loop and `createCharacterWalkFixture('right-knee-reversal')` returns an otherwise matching loop with one bad right-knee key. It does not alter the existing hop fixture.

## Review sequence

1. Inspect the scene summary and pin its revision. Ask for bounded motion analysis over frames 0–48, step 6, with the hips, knees and feet as targets. Require a complete result, the exact sampled frame list, no unmeasured frames and matching foot endpoint closure.
2. Read `spatial` for both hip groups, both knee groups and both feet at the same nine frames. Compare knee world pivots with their hip pivots. At support frames, verify each foot remains on its own side and its world pivot stays within the fixture's 1 mm drift allowance. At passing, verify the feet lift above the ground and allow only the authored 2–5 cm crossover. At strike, verify the foot descends toward the support plane before the next planted sample.
3. Check the ankle guards' `parentGroupId` and IDs. Their authored parents stay attached to the same knee groups through every sample. Inspect the front `screen-layout` at 512 × 512 for a passing frame. Convert the child and parent normalized rectangle centers into pixels with `(childCenter - parentCenter) * sampleSize`; report both axes.
4. Check the loop through `shot-plan` at the front camera for frames 0, 12, 24, 36 and 48. Five 256 × 256 cells form a 768 × 512 sheet, below the 1024 px per-side cap. Compare first and last displayed poses and retain the authored frame 48 boundary.
5. Before making a timing diagnosis in a live editor, read `viewport-stats` during playback. Record the observed animation cadence and receipt age. If there is no current receipt, report timing as unobserved; do not infer it from the fixture or the authored 24 fps.

## Defect and repair check

Run the recipe first on the clean fixture and then on the knee-reversal variant. Both loops have matching endpoints, and the bad clip still closes at frame 48. The reversal appears on the right side at frame 30, within interval 24–30. Repair only `right-knee` frame 30 with `set-key` using the fixture's original local position `{x: 0.03, y: -0.48, z: 0}` and identity rotation. Repeat the pinned motion and spatial reads. Compare the rest transforms, ankle-guard IDs and every track except the repaired right-knee key.

The regression `src/scripting/characterWalkWorkflow.test.ts` runs this sequence, including the deliberate mild crossover and the uncrossed support check. Run it with the established animation coverage:

```sh
npm test -- src/scripting/characterWalkWorkflow.test.ts src/scripting/characterWorkflow.test.ts src/scripting/animationPreview.test.ts src/scripting/motionAnalysis.test.ts src/scripting/viewportStats.test.ts
```

The fixture has nine samples across the 48-frame loop and no unsampled frames in this bounded check. It does not establish natural gait quality between samples, real-world ground contact, clothing or body clearance, or a live editor's playback cadence. Those points need denser authoring review, a full silhouette judgment and a current viewport timing receipt.
