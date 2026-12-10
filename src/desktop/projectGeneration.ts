/**
 * Project identity advances only at the successful replacement boundary.
 * A failed or cancelled open returns `null` and must not change authorization.
 */

export interface ReplacedProjectIdentity {
  document: { name: string }
}

/** Advance the generation for a successful replacement, never for a failure. */
export function advanceProjectGeneration(
  current: number,
  replaced: ReplacedProjectIdentity | null,
): number {
  return replaced === null ? current : current + 1
}

/** Stable project name used for registration and rename notices. */
export function projectIdentityName(
  current: string,
  replaced: ReplacedProjectIdentity | null,
): string {
  return replaced === null ? current : replaced.document.name
}

/**
 * Whether an async project-owned outcome still belongs to the open project.
 * A save, export or sprite-sheet callback that completes after a replacement
 * must not publish status over the new project's feedback.
 */
export function isProjectGenerationCurrent(
  current: number,
  request: number,
): boolean {
  return current === request
}

export interface OperationIdentity {
  generation: number
  operationId: number
}

/**
 * Whether an async dialog outcome still belongs to the dialog instance that
 * started it. A reopened dialog gets a fresh operation id even for the same
 * project, so a late save callback cannot publish status or close its successor.
 */
export function isOperationCurrent(
  currentGeneration: number,
  currentOperationId: number,
  operation: OperationIdentity,
): boolean {
  return (
    currentGeneration === operation.generation &&
    currentOperationId === operation.operationId
  )
}
