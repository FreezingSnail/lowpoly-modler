# Editor findings

Paths below refer to the repository at planning time. This was a source and existing-evidence review. No live modeling session, fresh screenshot, scene export or participant trial was performed.

| Evidence | Implication |
| --- | --- |
| [Original product spec](../../../design-spec.md) targets novice laptop authors. Earlier Beads v5e.8 and ey5.25 closed without completed participant checkpoints. The latter records feedback about face pull and crowded round-end handles. | Include an actual trackpad study, a whole-face action and a retained precision path. |
| [Existing 1280×800 capture](../../../../evidence/lowpoly-modler-vxdf.22/cases/character-loaded.png) shows roughly 680×570 drawable pixels, about 38%. [App](../../../../src/App.tsx) supplies a 176 px rail overriding the generic default. [Inspector](../../../../src/ui/sidebarLayout.ts) defaults to 400 px with a 280 px minimum. | Re-measure current defaults before editing. Changing only the generic rail value will miss the application. |
| [Shell](../../../../src/ui/WorkspaceShell.tsx), [sizing](../../../../src/ui/workspaceLayout.ts) and [workspace state](../../../../src/ui/workspaceState.ts) already separate layout from interaction. [Tool rail](../../../../src/ui/WorkspaceToolRail.tsx) hosts different tools per workspace. | Keep mounted drafts, mode guards, keyboard resize and Animate dock. Do not force Paint controls into the narrow Build rail. |
| App exposes nine text primitives after round settings. The add handler uses a count-based slot and UV allocation. The [stool](../../../../src/editor/projectTemplates.ts) is a project template. | Keep the primitive path working. Insert stool contents into the current scene without invoking project replacement. |
| [Existing insertion](../../../../src/scripting/liveEditorApi.ts) remaps a picked document, appends, validates and applies. [The remapper](../../../../src/editor/componentInsert.ts) copies all materials and pages, can carry project extras, strips profiles, wraps roots and manually clones some buffers. | Extract only dependencies first. Test height data, texture ownership, metadata isolation and wrapper depth explicitly. Keep the UI independent of desktop picker and bridge availability. |
| [Codec](../../../../src/storage/projectArchive.ts) stores project JSON plus texture, normal and height images. [Document](../../../../src/editor/document.ts) permits shared pages with an external owner. | Reuse the codec. Validate independent bytes and reassign ownership within the selection. |
| [Ground bounds](../../../../src/viewport/dropToGround.ts) use world vertices. [Socket docking](../../../../src/ui/socketDocking.ts) already supports temporary previews, roll and clearance. Socket roles are mount, ground-contact, hitch and placement. | Use those semantics. Anatomical names do not require new global socket roles. |
| Local Manta-recovery-r59.lowpoly contains Hands • pose reference with Right • grip (8 parts) and Left • support (7). Both group pivots are at zero under a common ancestor. No verified Medusa gun source was found. | Preserve world transforms during extraction. Author a meaningful hand pivot and grip contact independently. Avoid adding a dependency on an untracked study file. |

## Existing and proposed paths

```mermaid
flowchart LR
  Shape[Basic shape] --> Add[Existing primitive creation]
  Kit[Built-in catalog] --> Decode[Validated standalone fragment]
  Mine[Personal library] --> Decode
  Decode --> Remap[Component remap and append]
  Add --> Session[Editor session]
  Remap --> Session
  Session --> Extract[Extract selection and validate]
  Extract --> Mine
  Starter[New starter project] --> Lifecycle[Guarded project replacement]
  Lifecycle --> Session
```

## Integration references

Use [workspace regression flow](../../../../test/desktop/dom/workspace-rig-flow.mjs), [toolbar checks](../../../../test/desktop/dom/toolbar-layout-flow.mjs), [sidebar sizing](../../../../test/desktop/dom/sidebar-resize-layout.mjs), [dock checks](../../../../test/desktop/dom/socket-dock-flow.mjs) and the [new study protocol](validation.md). Update legacy layout expectations deliberately and retain behavioral coverage.
