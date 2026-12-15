/**
 * Pure model helpers for the Paint texture panel (lowpoly-modler-nvk).
 *
 * The panel answers three questions at a glance: which part/face/page is
 * being painted, which channel (colour vs height) the tools target, and how
 * widely a shared page's scope reaches. These helpers keep that wording and
 * the page-picker filtering/clamping out of the JSX so they stay testable.
 */

import type { ProjectDocument } from '../editor/document'
import type { PaintSurfaceChannel } from '../paint/heightMap'

/** Smallest / largest widths (px) the floating paint panel may be resized to. */
export const PAINT_PANEL_MIN_WIDTH = 260
export const PAINT_PANEL_MAX_WIDTH = 560
export const PAINT_PANEL_DEFAULT_WIDTH = 356

/** One selectable texture page in the picker. */
export interface PaintPageOption {
  id: string
  label: string
  width: number
  height: number
}

/**
 * Filter page options by a case-insensitive substring of the label, the
 * dimensions (`512×256` / `512x256`), or the id. Blank query returns all.
 */
export function filterPaintPages(
  pages: readonly PaintPageOption[],
  query: string,
): PaintPageOption[] {
  const needle = query.trim().toLowerCase()
  if (needle === '') {
    return [...pages]
  }
  return pages.filter((page) => {
    const haystacks = [
      page.label.toLowerCase(),
      page.id.toLowerCase(),
      `${page.width}x${page.height}`,
      `${page.width}×${page.height}`,
    ]
    return haystacks.some((haystack) => haystack.includes(needle))
  })
}

/** Clamp a requested paint-panel width into the supported range. */
export function clampPaintPanelWidth(value: number): number {
  if (!Number.isFinite(value)) {
    return PAINT_PANEL_DEFAULT_WIDTH
  }
  return Math.min(
    PAINT_PANEL_MAX_WIDTH,
    Math.max(PAINT_PANEL_MIN_WIDTH, Math.round(value)),
  )
}

/** A part referencing a paint page, for shared-scope summaries. */
export interface PaintScopePart {
  name: string
  editable: boolean
}

/** Compact shared-page scope: a count plus at most two example names. */
export interface PaintScopeSummary {
  count: number
  isShared: boolean
  blockedCount: number
  /** One-line summary; never a full part-name wall for shared pages. */
  summary: string
}

export function describePaintScope(
  referencedParts: readonly PaintScopePart[],
): PaintScopeSummary {
  const count = referencedParts.length
  const blockedCount = referencedParts.filter((part) => !part.editable).length
  if (count === 0) {
    return { count, isShared: false, blockedCount, summary: 'Not used by any part face' }
  }
  if (count === 1) {
    const only = referencedParts[0]!
    return {
      count,
      isShared: false,
      blockedCount,
      summary: `Used by ${only.name}${only.editable ? '' : ' (inaccessible)'}`,
    }
  }
  const examples = referencedParts
    .slice(0, 2)
    .map((part) => `${part.name}${part.editable ? '' : ' (inaccessible)'}`)
    .join(', ')
  return {
    count,
    isShared: true,
    blockedCount,
    summary: `Shared page — affects ${count} parts (e.g. ${examples})`,
  }
}

/** The texture page a face maps to, or null for solid/unmapped faces. */
export function textureIdForFace(
  document: ProjectDocument,
  partId: string | null,
  faceId: string | null,
): string | null {
  if (partId === null || faceId === null) {
    return null
  }
  const part = document.parts.find((candidate) => candidate.id === partId)
  const face = part?.mesh.faces.find((candidate) => candidate.id === faceId)
  return face?.textureId ?? null
}

/** Whether the given face exists and is solid (no texture mapping yet). */
export function isSolidFace(
  document: ProjectDocument,
  partId: string | null,
  faceId: string | null,
): boolean {
  if (partId === null || faceId === null) {
    return false
  }
  const part = document.parts.find((candidate) => candidate.id === partId)
  const face = part?.mesh.faces.find((candidate) => candidate.id === faceId)
  return face !== undefined && face.textureId === null
}

/** Human label for the active paint channel. */
export function paintChannelLabel(channel: PaintSurfaceChannel): string {
  return channel === 'height' ? 'Height' : 'Color'
}

/** Persistent Paint header target summary. */
export interface PaintTargetSummary {
  partLabel: string
  faceLabel: string
  pageLabel: string
  channelLabel: string
  faceIsSolid: boolean
  facePageId: string | null
}

export function describePaintTarget(input: {
  partName: string | null
  faceId: string | null
  faceIsSolid: boolean
  facePageId: string | null
  pageLabel: string | null
  pageIndex: number
  pageCount: number
  channel: PaintSurfaceChannel
}): PaintTargetSummary {
  const partLabel = input.partName ?? 'No part selected'
  const faceLabel =
    input.faceId === null
      ? 'No face selected'
      : input.faceIsSolid
        ? `Face ${input.faceId} · solid`
        : `Face ${input.faceId}`
  const pageLabel =
    input.pageLabel === null
      ? 'No page'
      : input.pageCount > 1
        ? `${input.pageLabel} · page ${input.pageIndex + 1} / ${input.pageCount}`
        : input.pageLabel
  return {
    partLabel,
    faceLabel,
    pageLabel,
    channelLabel: paintChannelLabel(input.channel),
    faceIsSolid: input.faceIsSolid,
    facePageId: input.facePageId,
  }
}
