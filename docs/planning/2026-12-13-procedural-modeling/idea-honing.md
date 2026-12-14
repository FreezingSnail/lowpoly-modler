# Decisions behind the revised plan

The user requested the same SlugDD and Luna-ready Beads workflow as before and authorized retiring or filing work as needed. The approved direction is native, data-driven geometry through MCP with no additional runtime for JavaScript.

- Preserve Phase 1 work and ordinary editing. External generators can provide indexed data.
- Extend the existing stable partId mechanism to more creators. In this codebase a named part can already be used later in its creation batch. Persistent IDs also support follow-up edits.
- Reuse create-arc for torus geometry, taper-part for profile scaling and bulging, bend-part for curvature, and primitive builders for sweep, extrusion and revolution.
- Represent surfaces with sampled numeric controls, explicit subdivisions and bounded interpolation. Use a strict create-shape discriminator for new primitive families so parameter-heavy shapes do not change the current Add menu.
- Keep the native API reusable by the human builder. A new interactive editor, retained generator history and more general topology operations are separate design work.
- Validate actual fidelity and efficiency with a previewable hull and conduit batch. No project file, application source or package dependency changes are needed during this planning revision.
