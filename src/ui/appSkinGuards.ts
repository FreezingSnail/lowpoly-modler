/**
 * App-level S3 skin guards (pure). Extracted from App.tsx so transform
 * start/field, pivot, join-faces, drop and align call sites can be tested
 * without mounting the app: a non-null reason means "refuse before any
 * session mutation", null means the edit may proceed.
 */
import type { ProjectDocument } from '../editor/document'
import {
  skinBlockReasonForIds,
  skinnedPartIdsForNodeIds,
  type SkinTopologyOperation,
} from '../editor/partSkin'

/** First skin block reason for node ids (parts/groups incl. subtree), or null. */
export function skinNodeBlockReason(
  doc: ProjectDocument,
  nodeIds: readonly string[],
  operation: SkinTopologyOperation,
): string | null {
  return skinBlockReasonForIds(doc, skinnedPartIdsForNodeIds(doc, nodeIds), operation)
}
