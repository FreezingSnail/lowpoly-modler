# Model quota switch evidence — 2026-12-24

Requested coordinator + implementation delegate model: `opencode/hy4-flash-free` (HY4.1 Flash Free).

Five initial wave delegates spawned with explicit `model: "opencode/hy4-flash-free"`:
- `lowpoly-modler-5pss.7.1` (I0) — ses_d56f3ecd4ffeJSqOqZVjDK9c44
- `lowpoly-modler-5pss.1.2` (M02) — ses_d56f3ecd4ffd2F8Fjb0kGH33CB
- `lowpoly-modler-5pss.5.4` (G4) — ses_d56f3ecc9ffeMa435WFY7KO33r
- `lowpoly-modler-5pss.3.1` (R01) — ses_d56f3ecd3ffdwdRli60yGSlPR7
- `lowpoly-modler-5pss.4.2` (A2) — ses_d56f3ecd0ffes1wDa4HpyOF0VI

Exact quota error returned by runtime:
`Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.`

Observed on sessions: I0, M02, G4 (first three idle/error results); quota exhaustion means all `opencode/hy4-flash-free` delegate work must move to authorized fallback. Per user override, affected implementation delegates switch to `opencode-go/muse-ember-1.1` (implementors low). No unrelated model substitutions; independent reviewers and non-implementation specialists remain on configured models. No permanent settings changes.

Coordinator remains on `opencode/hy4-flash-free` for orchestration while quota permits; if coordinator calls hit the same error, state is preserved and caller attention is required to switch the coordinator session.
