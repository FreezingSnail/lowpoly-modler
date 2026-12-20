/**
 * TypeScript bridge bundled offline by the C1 context replay runner.
 *
 * This module only imports public editor modules (project archive codec,
 * EditorSession and createLiveEditorApi). It emits ordered inspectDetails
 * query/result pages for the replay recipe and never writes project files.
 */

import { decodeProjectArchive } from '../../src/storage/projectArchive'
import { EditorSession } from '../../src/editor/session'
import { createLiveEditorApi } from '../../src/scripting/liveEditorApi'

export const MAX_REPLAY_PAGES_PER_QUERY = 3

export interface ReplayQueryPage {
  query: Record<string, unknown>
  result: unknown
}

export interface ReplayRecipe {
  id: string
  label: string
  kind: 'summary' | 'parts' | 'faces'
  queries: ReplayQueryPage[]
}

export interface ProjectReplayCorpus {
  projectName: string
  partCount: number
  groupCount: number
  faceCount: number
  largestPartFaceCount: number
  largestPartIndex: number
  recipes: ReplayRecipe[]
}

interface RecipeSpec {
  id: string
  label: string
  kind: 'summary' | 'parts' | 'faces'
  query: Record<string, unknown>
}

function replayRecipes(largestPartId: string): RecipeSpec[] {
  return [
    {
      id: 'summary',
      label: 'summary',
      kind: 'summary',
      query: { kind: 'summary' },
    },
    {
      id: 'parts',
      label: 'parts name/parentGroupId',
      kind: 'parts',
      query: { kind: 'parts', fields: ['name', 'parentGroupId'] },
    },
    {
      id: 'ids',
      label: 'parts ids',
      kind: 'parts',
      query: { kind: 'parts', fields: [] },
    },
    {
      id: 'names',
      label: 'parts name',
      kind: 'parts',
      query: { kind: 'parts', fields: ['name'] },
    },
    {
      id: 'transforms',
      label: 'parts transforms',
      kind: 'parts',
      query: {
        kind: 'parts',
        fields: ['name', 'position', 'rotation', 'scale', 'pivot'],
      },
    },
    {
      id: 'faces',
      label: 'faces paint slots',
      kind: 'faces',
      query: {
        kind: 'faces',
        partId: largestPartId,
        fields: ['paintable', 'textureId', 'materialId'],
      },
    },
    {
      id: 'colors',
      label: 'faces baseColor',
      kind: 'faces',
      query: {
        kind: 'faces',
        partId: largestPartId,
        fields: ['baseColor'],
      },
    },
    {
      id: 'single',
      label: 'single part',
      kind: 'parts',
      query: {
        kind: 'parts',
        partId: largestPartId,
        fields: ['name', 'parentGroupId'],
      },
    },
  ]
}

function nextCursorOf(result: unknown): { revision: number; offset: number } | null {
  if (typeof result !== 'object' || result === null || Array.isArray(result)) {
    throw new Error('inspection result is not an object')
  }
  const cursor = (result as { nextCursor?: unknown }).nextCursor
  if (cursor === null) return null
  if (typeof cursor !== 'object' || cursor === null || Array.isArray(cursor)) {
    throw new Error('inspection result nextCursor is malformed')
  }
  const { revision, offset } = cursor as { revision?: unknown; offset?: unknown }
  if (
    typeof revision !== 'number' ||
    !Number.isSafeInteger(revision) ||
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 0
  ) {
    throw new Error('inspection result nextCursor fields are malformed')
  }
  return { revision, offset }
}

export function createReplayEditor(bytes: Uint8Array) {
  const document = decodeProjectArchive(bytes)
  const session = new EditorSession(document)
  // No selection and no project name override: the archive identity is read
  // exactly as stored.
  const api = createLiveEditorApi({ session })
  return { document, session, api }
}

export function buildProjectReplayCorpus(bytes: Uint8Array): ProjectReplayCorpus {
  const { document, session, api } = createReplayEditor(bytes)

  let largestIndex = 0
  let largestFaceCount = -1
  for (let index = 0; index < document.parts.length; index += 1) {
    const faceCount = document.parts[index].mesh.faces.length
    if (faceCount > largestFaceCount) {
      largestFaceCount = faceCount
      largestIndex = index
    }
  }
  const largestPart =
    document.parts.length > 0 ? document.parts[largestIndex] : null
  if (largestPart === null || largestFaceCount < 0) {
    throw new Error('project has no parts to scope face queries')
  }

  const revision = session.revision
  const recipes: ReplayRecipe[] = []
  for (const spec of replayRecipes(largestPart.id)) {
    const queries: ReplayQueryPage[] = []
    let cursor: { revision: number; offset: number } | undefined
    for (let pageIndex = 0; pageIndex < MAX_REPLAY_PAGES_PER_QUERY; pageIndex += 1) {
      const query =
        cursor === undefined
          ? { ...spec.query }
          : { ...spec.query, cursor: { revision: cursor.revision, offset: cursor.offset } }
      const result = api.inspectDetails(query)
      queries.push({ query, result })
      if (typeof result !== 'object' || result === null || Array.isArray(result)) {
        throw new Error(`inspection result for ${spec.id} is not an object`)
      }
      const reportedKind = (result as { kind?: unknown }).kind
      if (reportedKind !== spec.kind) {
        throw new Error(`inspection kind mismatch for ${spec.id}`)
      }
      const next = nextCursorOf(result)
      if (next === null) break
      if (next.revision !== revision) {
        throw new Error(`cursor revision mismatch for ${spec.id}`)
      }
      const previousOffset = cursor?.offset ?? 0
      if (next.offset <= previousOffset) {
        throw new Error(`cursor did not advance for ${spec.id}`)
      }
      cursor = next
    }
    recipes.push({ id: spec.id, label: spec.label, kind: spec.kind, queries })
  }

  const faceCount = document.parts.reduce(
    (total, part) => total + part.mesh.faces.length,
    0,
  )
  return {
    projectName: document.name,
    partCount: document.parts.length,
    groupCount: document.groups.length,
    faceCount,
    largestPartFaceCount: largestFaceCount,
    largestPartIndex: largestIndex,
    recipes,
  }
}

export interface StaleCursorProbe {
  rejected: boolean
  code: string | null
  revisionBefore: number
  revisionAfter: number
}

/**
 * Exercise the shared inspection stale-cursor contract on a fresh session.
 * Returns only the stable error code, never the scene rows or cursor bytes.
 */
export function probeStaleCursorRejection(bytes: Uint8Array): StaleCursorProbe {
  const { session, api } = createReplayEditor(bytes)
  const revisionBefore = session.revision
  const first = api.inspectDetails({ kind: 'parts', fields: [] })
  const cursor = nextCursorOf(first)
  if (cursor === null) {
    return {
      rejected: false,
      code: 'no-cursor',
      revisionBefore,
      revisionAfter: revisionBefore,
    }
  }
  session.apply((current) => ({ ...current, name: `${current.name} changed` }))
  const revisionAfter = session.revision
  let rejected = false
  let code: string | null = null
  try {
    api.inspectDetails({ kind: 'parts', fields: [], cursor })
  } catch (error) {
    rejected = true
    code =
      typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      typeof (error as { code: unknown }).code === 'string'
        ? (error as { code: string }).code
        : 'unknown-error'
  }
  return { rejected, code, revisionBefore, revisionAfter }
}
