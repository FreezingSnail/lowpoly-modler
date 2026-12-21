# Plan A · Instructions for character modeling agents

This plan changes how agents use Modler today. It can ship before [Plan B](code-changes.md). The goal is to catch silhouette, attachment, contact and framing errors while they are still cheap to fix. Use Lindverne as a review example, never as the default style or a required test asset.

## A1 · Put the guidance where agents encounter it

Write a short character workflow in a new section of [the desktop MCP guide](../../desktop-mcp.md). Link it from [the specialist workflow](../../specialist-workflow.md). Put the actionable checks in the guided and role-specific prompt text in `src-tauri/crates/modler-mcp/src/specialist.rs`. Give the director the reference brief, blockout the proportion checks, surface the material decisions, animation the contact checks, cinematography the framing checks and review the evidence criteria. Use existing handoff fields and role grants.

For standard sessions, make the same workflow discoverable through the existing modeling reference and its examples. Check discovery from a fresh full and compact session. Preserve the unconfigured server instruction constants in `lib.rs`, catalog fingerprints, tool lists and permissions. If a standard agent cannot discover the guide, record that failure and propose a separately versioned entry point. Keep repo task tracking instructions separate from modeling prompts.

**Suggested short instruction**

> Inspect the current scene and available tools. For a character, identify the strongest reference for each view, measure major proportions, and map silhouette, attachment, paint and motion decisions. Check a neutral blockout against the source before detailing. Review changed regions up close and in the full silhouette. For animation, verify contacts and the displayed loop in the intended shot. Preserve unrelated work. State what you could not verify.

## A2 · Make the reference brief useful during construction

The agent keeps a short working record, updating it when better evidence arrives. A focused revision only needs the affected rows. Proceed on visible evidence and mark uncertain details. Request a missing view only when it would materially change the work. Keep user-provided assets local unless directed otherwise.

| Decision | What to record | Example from this session |
| --- | --- | --- |
| Scale | Measure in head heights or fractions of crown-to-sole height. Exclude horns, hair ornaments and weapons. Note footwear and perspective. | Check shoulder, waist, hip, knee and ankle levels in the front view. Preserve adult proportions. |
| Depth and attachment | Record the parent, contact point and strongest supporting angle. | Side and rear views establish where the horn clasps meet the twin tails. |
| Geometry | Model outlines, thickness, moving parts and changes in profile. | Contoured head, fitted torso, four distinct points on each hip guard, heel and sole. |
| Surface | Paint small details that follow a surface. Test transparency from both sides. | Painted features on the curved head, asymmetric thigh lace, translucent halter. |
| Motion | Record rest, support, release, landing and final hold. | Vertical grounded sword at rest, lifted during the hop, tucked free leg, readable peace sign. |

Prefer the user's latest direction where references conflict. Preserve intentional asymmetry. Use mirrored copies before rigging where supported, then detail each side independently. Use profile lofts or sweeps for tapered forms when available. Recheck the profile before adding trim.

## A3 · Review at the points where mistakes become expensive

| Stage | Evidence to inspect | Response to a failure |
| --- | --- | --- |
| Neutral blockout | Comparable front, profile and rear views with consistent scale. Compare measured landmarks, negative space and attachment roots. | Change mass or pivot placement first. Label inferred depth when only one view exists. |
| Surface pass | Isolated detail and full figure under final lighting. Check face curvature, motifs on the correct side, sheer layers and guard outline. | Repair the smallest affected region and repeat the same views. |
| Primary motion | Rest, deepest crouch, takeoff, apex, first contact, compression and recovery. Check the planted point, bend direction, grip and prop tip. | Repair primary keys before hair or ribbon follow-through. Inspect neighboring frames. |
| Delivery | Actual saved shot at requested aspect. Check limb and weapon extremes, gesture readability and first versus last displayed frame as well as the authored boundary. | Adjust framing or motion according to the cause. Recheck after the environment is added. |

Start with a scene summary and pin edits to its revision. On conflict inspect the intervening changes and rebuild only the affected edits. Check the live catalog before using a feature. For example, an editor IK panel does not guarantee an MCP solver. Use ordinary local pose keys when necessary. Use full `render_scene` views or compact `render_preview` cells when supported. Otherwise compare individual pinned renders. Use the same saved camera for motion comparisons. A sampled sheet cannot prove full coverage.

For an existing model, preserve the rest pose, IDs, unrelated tracks and project destination. Keep scenery outside the animated root. Respect requests for in-editor review and avoid unsolicited exports. Verify the saved project and report any unsampled intervals or unavailable views. These are internal checks requiring no extra approval rounds.

## A4 · Evaluate before rollout

Run the current and proposed guidance on the same two synthetic briefs with equal tool budgets and the same available views. One is a stylized figure with asymmetric paint, paired rear attachments and a grounded prop. The other is a small robot with a hinged tool and intentionally oversized head. Include a late request to replace a wave with a V while preserving the lower body.

Score first-pass landmark error, incorrect attachment count, geometry versus paint mistakes, missed contact or crop defects, correction rounds and tool calls. Use fixture-defined landmark tolerances and a reviewer who sees the same views without prompt labels. Require correct side and parentage, preserved unrelated tracks, no unauthorized export, and detection of a deliberately cropped tip. Compare correction rounds to baseline and revise any instruction that adds work without catching a defect.

Run the specialist and baseline catalog tests with `cargo test --manifest-path src-tauri/Cargo.toml -p modler-mcp`. Exercise example discovery with `npx vitest run src/scripting/modelingReferenceQuery.test.ts src/scripting/modelingExamplesExecution.test.ts`. Ship the guide and prompt updates together after the checks pass. Plan B examples enter the guide only once their commands are discoverable on the running helper.
