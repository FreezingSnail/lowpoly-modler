# Project save and replacement

## Current behavior

```mermaid
flowchart LR
    Save[Save] --> Encode[Encode current document as archive]
    Encode --> Write[Desktop dialog and direct write]
    Encode --> Download[Browser download]
    Open[Open] --> Decode[Decode and validate archive]
    Decode --> Cancel[Cancel active work]
    New[New Session] --> Cancel
    Cancel --> Replace[Replace document and notify session listeners]
    Replace --> Generation[Advance project generation in App]
    Generation --> Reset[Reset UI and notify integrations]
```

- Native save writes directly to the selected path. The existing desktop failure mode returns before the write and therefore cannot prove that an interrupted overwrite preserves an existing file. The agent profile writer has a local example of writing and renaming a sibling file. Its fixed temporary filename is a poor fit for independent or overlapping project saves. [Native save](../../../../src-tauri/src/files.rs#L38) · [Injected failure](../../../../src-tauri/src/files.rs#L92) · [Profile save](../../../../src-tauri/src/acp/profile.rs#L206)
- The browser starts an archive download and returns the encoded bytes and suggested name. It has no callback confirming that a file reached disk. Desktop save can distinguish successful write, cancellation, and failure. [Browser download](../../../../src/ui/projectFile.ts#L54) · [Desktop adapter](../../../../src/desktop/projectIo.ts#L55)
- The session exposes the preview and committed document separately. Undo and redo restore prior snapshot objects and advance the monotonic revision. A saved snapshot baseline can recognize a return to the same history entry after Undo. Revision equality alone cannot. A save completing after another edit can mark its captured snapshot saved while the currently displayed project remains dirty. [Session snapshots](../../../../src/editor/session.ts#L55) · [Undo and redo](../../../../src/editor/session.ts#L192) · [Save handler](../../../../src/App.tsx#L2946)
- Open and New share parts of replacement through the React component. The document replacement emits synchronously before the generation advances, so a session subscriber can observe the new document before the new generation. Open also clears pending import UI when the picker starts, even if the user cancels. Import itself applies a normal undoable edit. [Session replacement](../../../../src/editor/session.ts#L239) · [Replacement plumbing](../../../../src/App.tsx#L3075) · [Open and New](../../../../src/App.tsx#L3155) · [Import commit](../../../../src/App.tsx#L3265)
- Existing stale-work checks use distinct identities for distinct reasons. Scene grants and texture links follow project generation. Weld also pins revision, target selection, and view state. A dialog can become stale when reopened within the same project. Preserve the narrower checks when moving project ownership. [Desktop scene client](../../../../src/scripting/desktopSceneClient.ts#L126) · [Operation identity](../../../../src/desktop/projectGeneration.ts#L30) · [Weld commit checks](../../../../src/editor/weldPartsAction.ts#L397) · [Texture coordinator](../../../../src/paint/asepriteCoordinator.ts)

## Design implications

1. Atomic native overwrite can ship independently of the lifecycle changes. Use a uniquely named sibling temporary file and publish the completed archive in one replacement step. Cover creation, successful overwrite, injected failure after staging begins, and cleanup. Verify desktop behavior on the supported host. A power-loss durability guarantee would need separate verification.
2. Put the saved snapshot baseline with project lifecycle state. A successful save advances that baseline for its own project and snapshot. Cancellation and failure leave the baseline where it was. If overlapping saves are permitted, define completion order or serialize writes.
3. Validate a candidate first. Once replacement is accepted, invalidate the old generation before publishing the new document, and notify native and paint integrations through the existing adapters. Invalid or cancelled Open should keep the current project, history, and grant. Verify what should happen to an import already in progress.
4. The repository already tests archive versions 1–3 and packaged open/save success, cancel, failure, and invalid input. Extend those flows to prove previous on-disk bytes survive a failed overwrite. [Archive tests](../../../../src/storage/projectArchive.test.ts) · [Desktop verification](../../../../test/desktop/README.md)

## Decisions for design

- Should Open and New offer Save, Discard, and Cancel for a dirty project? Should the initial scope include closing the window or leaving the browser tab?
- For the browser, should initiating a download count as the saved baseline or be treated as a separate state because completion is unobservable?
- The texture-link lifecycle work in `lowpoly-modler-61z` already calls for synchronous invalidation on project replacement. Coordinate the generation boundary there.
