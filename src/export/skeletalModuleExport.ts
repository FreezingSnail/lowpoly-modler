/**
 * M1: standalone-module skeletal export description.
 *
 * Pure projection over the public S5/S6 planner
 * (`planSkeletalExport`): names the canonical joint order a weighted
 * module installed on a host will export under, which installed parts
 * carry its skins, and keeps the standalone-module profile distinct from
 * the bundled and library profiles. Owns no GLB bytes — `exportGlb.ts`
 * remains the only writer (read-only reuse here).
 */
import type { ProjectDocument } from '../editor/document'
import { resolveInstalledSkinPartIds, type WeightedModuleMetadata, type WeightedModuleExchangePlan } from '../editor/weightedModule'
import {
  planSkeletalExport,
  skeletalLibrarySkinName,
  type SkeletalExportPlan,
} from './skeletalExport'

export type SkeletalModuleExportProfile = 'standalone-module-skeletal'

export interface SkeletalModuleExportDescription {
  profile: SkeletalModuleExportProfile
  /** Export namespace / family the module binds against. */
  namespace: string
  /** Canonical joint order donors/hosts must agree on. */
  jointOrder: string[]
  /** Canonical skin name shared with the skeletal library profile. */
  skinName: string
  /** Installed part ids carrying this module's skins, in plan order. */
  skinnedPartIds: string[]
  /** Closed binding set the module depends on (sorted). */
  closedBindingSet: string[]
  layoutDigest: string
  plan: SkeletalExportPlan
}

/**
 * Describe the standalone-module skeletal export for `document` after a
 * weighted module install. Throws the planner's
 * `skinned-export-unsupported` error unchanged when the host/document
 * cannot export skeletally (mixed profile, missing skins, bad binds).
 */
export function describeSkeletalModuleExport(
  document: ProjectDocument,
  metadata: WeightedModuleMetadata,
  exchangePlan?: Pick<WeightedModuleExchangePlan, 'installedSkinPartIds'>,
): SkeletalModuleExportDescription {
  const plan = planSkeletalExport(document)
  const resolved = exchangePlan?.installedSkinPartIds !== undefined && exchangePlan.installedSkinPartIds.length > 0
    ? exchangePlan.installedSkinPartIds
    : resolveInstalledSkinPartIds(document, metadata)
  const skinPartIds = new Set(resolved)
  const installed = plan.parts.filter((p) => skinPartIds.has(p.partId)).map((p) => p.partId)
  return {
    profile: 'standalone-module-skeletal',
    namespace: plan.definition.exportNamespace,
    jointOrder: plan.joints.map((j) => j.bindingName),
    skinName: skeletalLibrarySkinName(plan.definition.exportNamespace),
    skinnedPartIds: installed,
    closedBindingSet: [...metadata.closedBindingSet],
    layoutDigest: metadata.layoutDigest,
    plan,
  }
}
