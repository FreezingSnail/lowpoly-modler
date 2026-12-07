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
