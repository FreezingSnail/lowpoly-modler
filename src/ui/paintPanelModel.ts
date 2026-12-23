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
import { inspectSolidPalette } from '../scripting/solidPalette'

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

/**
 * X11 (c6e1.11): explicit painting-scope readout. Derived only from the
 * committed document + current paint selection — no new painting engine.
 * Three scopes stay labelled distinctly: texture painting (one face/page),
 * solid-palette recolor (Solid Palette panel, selection-wide), and invalid
 * targets (deleted part/face/page), which read out safely without throwing.
 */
export type PaintScopeKind = 'texture' | 'solid' | 'none' | 'invalid'

export interface PaintScopeReadout {
  kind: PaintScopeKind
  /** Distinct scope label shown before painting. */
  scopeLabel: string
  reason: string | null
  partId: string | null
  partLabel: string
  faceId: string | null
  faceLabel: string
  channel: PaintSurfaceChannel
  channelLabel: string
  pageId: string | null
  /** Owning part of the face's page (`TextureRecord.ownerPartId`), if any. */
  ownerPartId: string | null
  ownerLabel: string | null
  ownerGroupLabel: string | null
  ownerIsCurrentPart: boolean
  /** Human label of the active page (texture kind). */
  pageLabel: string | null
  /** Accessible (non-blocked) referencing parts; the scoped part for solid. */
  affectedPartIds: string[]
  affectedPartCount: number
  /** Accessible faces on the page (texture) or eligible faces (solid). */
  affectedFaceCount: number
  affectedPageCount: number
  /** All parts/faces referencing the page, blocked included (honest reach). */
  pageReachPartCount: number
  pageReachFaceCount: number
  /** Accessible subset of the page reach (aliases of affected* for texture). */
  accessiblePartCount: number
  accessibleFaceCount: number
  /** Faces on blocked (locked/hidden) referencing parts. */
  blockedFaceCount: number
  /** Mapped/material/alpha faces excluded from the solid scope; locked or
   * hidden parts sharing a texture page. Counted, never affected. */
  protectedFaceCount: number
  blockedPartCount: number
  /** Solid Palette oracle counts for the scoped part (solid kind only). */
  solid: {
    eligibleFaceCount: number
    protectedFaceCount: number
    examinedFaceCount: number
    colorCount: number
  } | null
  /** One-line header explanation of the affected scope. */
  summary: string
}

const emptyReadout = (
  kind: PaintScopeKind,
  scopeLabel: string,
  reason: string | null,
  channel: PaintSurfaceChannel,
): PaintScopeReadout => ({
  kind,
  scopeLabel,
  reason,
  partId: null,
  partLabel: 'No part selected',
  faceId: null,
  faceLabel: 'No face selected',
  channel,
  channelLabel: paintChannelLabel(channel),
  pageId: null,
  pageLabel: null,
  ownerPartId: null,
  ownerLabel: null,
  ownerGroupLabel: null,
  ownerIsCurrentPart: false,
  affectedPartIds: [],
  affectedPartCount: 0,
  affectedFaceCount: 0,
  affectedPageCount: 0,
  pageReachPartCount: 0,
  pageReachFaceCount: 0,
  accessiblePartCount: 0,
  accessibleFaceCount: 0,
  blockedFaceCount: 0,
  protectedFaceCount: 0,
  blockedPartCount: 0,
  solid: null,
  summary: reason ?? scopeLabel,
})

export function describePaintScopeReadout(
  document: ProjectDocument,
  input: {
    partId: string | null
    faceId: string | null
    channel: PaintSurfaceChannel
    /** Page painting actually acts on (page picker); defaults to the face's page. */
    activePageId?: string | null
    /** Display label for the active page, when the caller has one. */
    pageLabel?: string | null
    hiddenPartIds?: ReadonlySet<string>
    lockedPartIds?: ReadonlySet<string>
  },
): PaintScopeReadout {
  const { channel } = input
  if (input.partId === null) {
    return emptyReadout('none', 'No paint target', 'No part selected — select a part to paint.', channel)
  }
  const part = document.parts.find((c) => c.id === input.partId)
  if (part === undefined) {
    return {
      ...emptyReadout('invalid', 'No paint target', 'Selected part no longer exists — target invalidated.', channel),
      partId: input.partId,
    }
  }
  if (input.faceId === null) {
    return {
      ...emptyReadout('none', 'No paint target', 'No face selected — select a face to see its paint scope.', channel),
      partId: part.id,
      partLabel: part.name,
    }
  }
  const face = part.mesh.faces.find((c) => c.id === input.faceId)
  if (face === undefined) {
    return {
      ...emptyReadout('invalid', 'No paint target', 'Selected face no longer exists — target invalidated.', channel),
      partId: part.id,
      partLabel: part.name,
      faceId: input.faceId,
    }
  }
  const base = {
    partId: part.id,
    partLabel: part.name,
    faceId: face.id,
    faceLabel: `Face ${face.id}`,
    channel,
    channelLabel: paintChannelLabel(channel),
  }
  // Painting acts on the ACTIVE page (page picker), which can diverge
  // from the selected face's page. The face is used only for solid
  // detection when there is no active page / the face is unmapped.
  const activePageId = input.activePageId ?? face.textureId
  // Solid detection keys off the unmapped face itself; the texture branch
  // below is keyed by the active page (M2), falling back to the face page.
  if (face.textureId === null) {
    // Solid scope: reuse the Solid Palette oracle (same inventory the
    // oxt0 panel plans from) scoped to this part; never duplicate counts.
    const inventory = inspectSolidPalette({ ...document, parts: [part] })
    const totals = inventory.partTotals[0]!
    const solid = {
      eligibleFaceCount: totals.eligible,
      protectedFaceCount: totals.protected,
      examinedFaceCount: inventory.examinedFaceCount,
      colorCount: inventory.colors.length,
    }
    const partHasPage = part.mesh.faces.some((f) => f.textureId !== null)
    return {
      ...base,
      faceLabel: `Face ${face.id} · solid`,
      kind: 'solid',
      scopeLabel: 'Solid palette recolor',
      reason: null,
      pageId: null,
      pageLabel: null,
      ownerPartId: null,
      ownerLabel: null,
      ownerGroupLabel: null,
      ownerIsCurrentPart: false,
      affectedPartIds: [part.id],
      affectedPartCount: 1,
      affectedFaceCount: solid.eligibleFaceCount,
      affectedPageCount: 0,
      pageReachPartCount: 1,
      pageReachFaceCount: solid.eligibleFaceCount,
      accessiblePartCount: 1,
      accessibleFaceCount: solid.eligibleFaceCount,
      blockedFaceCount: 0,
      protectedFaceCount: solid.protectedFaceCount,
      blockedPartCount: 0,
      solid,
      summary: `Solid palette scope · ${paintChannelLabel(channel)} (color operation) · `
        + `In this part: ${solid.eligibleFaceCount} eligible face(s), ${solid.protectedFaceCount} protected. `
        + `Solid Palette panel applies selection-wide — its affected count may differ.`
        + (partHasPage ? '' : ' No page yet — Make face paintable to paint texture.'),
    }
  }
  if (activePageId === null) {
    return {
      ...emptyReadout('invalid', 'No paint target', 'Active paint page no longer exists — target invalidated.', channel),
      ...base,
      faceId: face.id,
    }
  }
  const page = document.textures.find((t) => t.id === activePageId)
  if (page === undefined) {
    return {
      ...emptyReadout('invalid', 'No paint target', 'Active paint page no longer exists — target invalidated.', channel),
      ...base,
      faceId: face.id,
    }
  }
  const pageLabel = input.pageLabel ?? page.id
  const owner = document.parts.find((p) => p.id === page.ownerPartId)
  const ownerGroupId = owner?.parentGroupId ?? null
  const ownerGroup = ownerGroupId === null
    ? null
    : (document.groups.find((g) => g.id === ownerGroupId) ?? null)
  const reachPartIds: string[] = []
  const accessiblePartIds: string[] = []
  let reachFaceCount = 0
  let accessibleFaceCount = 0
  let blockedFaceCount = 0
  const blocked = new Set<string>()
  for (const candidate of document.parts) {
    const count = candidate.mesh.faces.filter((f) => f.textureId === page.id).length
    if (count === 0) continue
    reachPartIds.push(candidate.id)
    reachFaceCount += count
    if (input.hiddenPartIds?.has(candidate.id) || input.lockedPartIds?.has(candidate.id)) {
      blocked.add(candidate.id)
      blockedFaceCount += count
    } else {
      accessiblePartIds.push(candidate.id)
      accessibleFaceCount += count
    }
  }
  const ownerIsCurrentPart = page.ownerPartId === part.id
  const shared = reachPartIds.length > 1
  const ownerLabel = owner?.name ?? page.ownerPartId
  const diverged = face.textureId !== null && face.textureId !== page.id
  return {
    ...base,
    kind: 'texture',
    scopeLabel: 'Texture painting',
    reason: null,
    pageId: page.id,
    pageLabel,
    ownerPartId: page.ownerPartId,
    ownerLabel,
    ownerGroupLabel: ownerGroup?.name ?? null,
    ownerIsCurrentPart,
    affectedPartIds: accessiblePartIds,
    affectedPartCount: accessiblePartIds.length,
    affectedFaceCount: accessibleFaceCount,
    affectedPageCount: 1,
    pageReachPartCount: reachPartIds.length,
    pageReachFaceCount: reachFaceCount,
    accessiblePartCount: accessiblePartIds.length,
    accessibleFaceCount,
    blockedFaceCount,
    protectedFaceCount: 0,
    blockedPartCount: blocked.size,
    solid: null,
    summary: `Texture painting · ${paintChannelLabel(channel)} · Page '${pageLabel}' owned by ${ownerLabel}`
      + `${ownerGroup ? ` (group ${ownerGroup.name})` : ''}`
      + `${ownerIsCurrentPart ? ' (this part)' : ' (not this part)'}`
      + `${shared && !ownerIsCurrentPart ? ' — shared atlas' : ''} · `
      + `used by ${reachFaceCount} face(s) across ${reachPartIds.length} part(s)`
      + `${blocked.size ? `; ${blocked.size} inaccessible (locked/hidden)` : ''}. `
      + `A stroke/fill reaches only painted pixels on accessible parts `
      + `(${accessibleFaceCount} face(s), ${accessiblePartIds.length} part(s)).`
      + (diverged ? ` (selected face is on page '${face.textureId}')` : ''),
  }
}

/**
 * Draft safety (X11): a paint draft (shape preview, staged normal/seed
 * preview) is pinned to part + page + channel. Switching part or channel
 * makes the pin stale, so the draft is discarded before it can write to
 * the new target. Pure decision only — discarding never touches the
 * document or session revision.
 */
export interface PaintDraftPin {
  partId: string | null
  textureId: string | null
  channel: PaintSurfaceChannel
  /**
   * Face target for face-scoped drafts (height seed). Omitted/undefined =
   * page-scoped draft (staged normal), face-agnostic.
   */
  faceId?: string | null
}

export function pinPaintDraft(input: PaintDraftPin): PaintDraftPin {
  return { ...input }
}

export function paintDraftDiscardReason(
  pin: PaintDraftPin,
  current: PaintDraftPin,
): string | null {
  if (pin.partId !== current.partId) return 'Draft discarded: the paint part changed before it was applied.'
  if (pin.textureId !== current.textureId) return 'Draft discarded: the paint page changed before it was applied.'
  if (pin.faceId !== undefined && pin.faceId !== current.faceId) return 'Draft discarded: the selected face changed before it was applied.'
  if (pin.channel !== current.channel) return 'Draft discarded: the paint channel changed before it was applied.'
  return null
}

export function isPaintDraftStale(pin: PaintDraftPin, current: PaintDraftPin): boolean {
  return paintDraftDiscardReason(pin, current) !== null
}
