/**
 * D01: caller-chosen stable part ids for mesh/profile creation commands.
 *
 * Pure helpers shared by the edit planner (`liveEditorApi`) and tests. The
 * six creation commands in design section D — `add-mesh`, `create-arc`,
 * `lathe-profile`, `extrude-profile`, `sweep-profile` and `loft-profile` —
 * accept the same optional `partId` grammar as `add-part`: a stable id
 * checked against both node namespaces (parts and groups) of the working
 * document, in batch order. When `partId` is omitted the legacy generated
 * id (`part-{kind}-r{baseRevision}-{commandIndex}`, collision-suffixed
 * deterministically) is produced byte-identically, so existing generated
 * ids never change.
 */

export type CreationCommandType =
  | 'add-mesh'
  | 'create-arc'
  | 'lathe-profile'
  | 'extrude-profile'
  | 'sweep-profile'
  | 'loft-profile'

/** Fallback id kind token per creation command (the legacy prefixes). */
export const CREATION_PART_ID_KIND_BY_COMMAND = {
  'add-mesh': 'mesh',
  'create-arc': 'arc',
  'lathe-profile': 'lathe',
  'extrude-profile': 'extrude',
  'sweep-profile': 'sweep',
  'loft-profile': 'loft',
} as const satisfies Record<CreationCommandType, string>

export type CreationPartIdResolution =
  | { ok: true; id: string; callerSupplied: boolean }
  | { ok: false; reason: 'duplicate-id'; partId: string }

/** Minimal structural view of a document's node id namespaces. */
export interface NodeIdDocument {
  readonly groups: readonly { readonly id: string }[]
  readonly parts: readonly { readonly id: string }[]
}

/** Every group and part id in `document` — the uniqueness namespace. */
export function usedNodeIds(document: NodeIdDocument): Set<string> {
  return new Set<string>([
    ...document.groups.map((group) => group.id),
    ...document.parts.map((part) => part.id),
  ])
}

/**
 * Deterministic legacy generated id for one creation event: the open
 * revision plus the command index identify it, and any collision with an
 * existing node id is resolved with a deterministic numeric suffix.
 */
export function generatedCreationPartId(
  usedIds: Iterable<string>,
  kind: string,
  baseRevision: number,
  commandIndex: number,
): string {
  const base = `part-${kind}-r${baseRevision}-${commandIndex}`
  const taken = usedIds instanceof Set ? usedIds : new Set(usedIds)
  let candidate = base
  let suffix = 1
  while (taken.has(candidate)) {
    candidate = `${base}-${suffix}`
    suffix += 1
  }
  return candidate
}

/**
 * Resolve the part id for one creation command against the working
 * document's used node ids. A caller-supplied `partId` is returned
 * verbatim when unused and reported as `duplicate-id` otherwise (the
 * caller raises the planner issue at `commands[i].partId` and the whole
 * batch rolls back); an omitted `partId` falls back to the legacy
 * generated id for `kind`.
 */
export function resolveCreationPartId(options: {
  partId?: string
  usedNodeIds: Iterable<string>
  kind: string
  baseRevision: number
  commandIndex: number
}): CreationPartIdResolution {
  const taken =
    options.usedNodeIds instanceof Set
      ? options.usedNodeIds
      : new Set(options.usedNodeIds)
  if (options.partId !== undefined) {
    if (taken.has(options.partId)) {
      return { ok: false, reason: 'duplicate-id', partId: options.partId }
    }
    return { ok: true, id: options.partId, callerSupplied: true }
  }
  return {
    ok: true,
    id: generatedCreationPartId(
      taken,
      options.kind,
      options.baseRevision,
      options.commandIndex,
    ),
    callerSupplied: false,
  }
}
