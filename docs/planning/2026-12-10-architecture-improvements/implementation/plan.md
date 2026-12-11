# Implementation plan

## Filed increments

These entries confirm that each increment has a Beads issue. Beads tracks implementation status and dependencies under epic `lowpoly-modler-7iz`. Use the [detailed design](../design/detailed-design.md) as the behavior and compatibility reference.

- [x] `lowpoly-modler-7iz.1` Atomic desktop project overwrites
- [x] `lowpoly-modler-7iz.2` One Open and New replacement boundary
- [x] `lowpoly-modler-7iz.3` Saved snapshots and dirty-project protection
- [x] `lowpoly-modler-7iz.4` Shared lock policy for deletion
- [x] `lowpoly-modler-7iz.5` Lock policy for transforms, geometry, and paint
- [x] `lowpoly-modler-7iz.6` In-place viewport transforms
- [x] `lowpoly-modler-7iz.7` MCP schema generation for a representative command family
- [x] `lowpoly-modler-7iz.8` MCP schema generation for the full batch

## 1. Atomic desktop project overwrites

**Objective** · Preserve the original archive during a failed overwrite.

**Implementation and tests** · Route the native project save command through a sibling temporary file and a single replacement step. Test initial save, overwrite, and a failure after staging starts. Check old bytes and temporary file cleanup on failure. Verify the existing archive fixtures and packaged native save flow.

**Integration and demo** · This increment can ship independently. Save a change over a project, inject a write failure, then reopen the previously saved archive.

## 2. One Open and New replacement boundary

**Objective** · Make project identity and document replacement observable together.

**Implementation and tests** · Introduce the lifecycle owner and connect it to the existing file adapters, session, and project-scoped integrations. Test invalid and cancelled Open, synchronous notification order, pending import, and stale project callbacks.

**Integration and demo** · This increment can start independently. Coordinate texture link invalidation with `lowpoly-modler-61z`. Open a project and start a new session while work from the previous project is pending. Verify only the replacement updates the editor.

## 3. Saved snapshots and dirty-project protection

**Objective** · Let users preserve, discard, or return to editing when Open or New would replace unsaved work.

**Implementation and tests** · Add a saved snapshot baseline and the Save, Discard, and Cancel flow. Test Undo and Redo, browser download initiation, save failure and cancellation, edits during Save, and old-generation callbacks.

**Integration and demo** · Build on increments 1 and 2. Use Save and Discard on dirty projects and cancel a replacement while keeping the current document and history.

## 4. Shared lock policy for deletion

**Objective** · Make deletion respect the same lock in the toolbar and automation.

**Implementation and tests** · Route both deletion paths through the existing document mutation and one lock check. Verify locked and hidden cases, indexed batch failure, all-or-nothing behavior, and one Undo step for a successful delete.

**Integration and demo** · This increment can start independently. Try deleting the same locked part from the UI and automation. Unlock it, delete it, and undo.

## 5. Lock policy for transforms, geometry, and paint

**Objective** · Protect locked parts from rest-transform, geometry, and paint changes across the supported edit paths.

**Implementation and tests** · Extend the policy to direct targets, group descendants, writable face regions, and external page updates. Test mixed batches and linked pages that include a locked part. Preserve existing undo and animation behavior.

**Integration and demo** · Build on increment 4 and coordinate pinned texture handling with `lowpoly-modler-61z`. Attempt to move a group containing a locked part and apply a linked texture update that touches it. Repeat after unlocking.

## 6. In-place viewport transforms

**Objective** · Keep viewport geometry and materials alive while a node or ancestor moves.

**Implementation and tests** · Apply ordinary transform matrices to the existing mesh, split shared scene math from viewport-owned logic, and preserve rebuilds for changed render inputs. Cover world transforms, rename metadata, raycast picking, cancellation, undo, and disposal.

**Integration and demo** · This increment can start independently. Repeatedly drag the imported camper and measure rebuild counts and frame time before and after on the same host. Measure texture bytes retained by undo after a fixed painting sequence on a representative project.

## 7. MCP schema generation for a representative command family

**Objective** · Prove one source of structural metadata through a real published schema and runtime command.

**Implementation and tests** · Start with the batch envelope and representative commands. Generate and check the artifact deterministically. Run the valid and invalid fixtures through the existing validator and verify Rust tool discovery uses the generated artifact.

**Integration and demo** · This increment can start independently. Display the generated schema for a migrated command and run a matching request through the editor.

## 8. MCP schema generation for the full batch

**Objective** · Apply the generation pattern to all 19 command types.

**Implementation and tests** · Move shared metadata into the common declarations and retain specialized runtime checks. Run the full fixture corpus, generated-output check, and native catalog and forwarding tests.

**Integration and demo** · Build on increment 7. Inspect the complete published apply schema and exercise requests from each command family against the runtime validator.
