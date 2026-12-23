/**
 * Read-only cost accounting for one edit-batch preflight.
 *
 * The live editor API owns validation and planning; this module only shapes
 * the resulting document, affected-id sets and expansion ledger into the
 * published preflight report. Keeping it dependency-light lets the same
 * accounting be reused by the multi-chunk transaction envelope without
 * touching the planner.
 */

import type { ProjectDocument } from '../editor/document'
import { MAX_CONFORM_WORK_PER_BATCH } from '../editor/procedural/conformPart'
import { MAX_SMOOTH_WORK_PER_BATCH } from '../editor/procedural/smoothPart'
import type {
  EditBatchAffectedIds,
  EditBatchChunk,
  EditBatchPreflightAffectedCounts,
  EditBatchPreflightCounts,
  EditBatchPreflightExpansion,
  EditBatchPreflightLimits,
  EditBatchPreflightUnsupportedCommand,
  EditCommand,
} from './editDsl'
import {
  MAX_BATCH_CHUNKS,
  MAX_BATCH_COMMANDS,
  MAX_EXPANSION_FACES_PER_COMMAND,
  MAX_EXPANSION_WORK_PER_BATCH,
  MAX_GENERATED_FACES_PER_BATCH,
  MAX_GENERATED_PARTS_PER_BATCH,
} from './editBatchDeclarations'

/** Configured limits echoed on every preflight result. */
export const EDIT_BATCH_PREFLIGHT_LIMITS: EditBatchPreflightLimits = {
  maxCommands: MAX_BATCH_COMMANDS,
  maxChunks: MAX_BATCH_CHUNKS,
  maxExpansionFacesPerCommand: MAX_EXPANSION_FACES_PER_COMMAND,
  maxGeneratedParts: MAX_GENERATED_PARTS_PER_BATCH,
  maxGeneratedFaces: MAX_GENERATED_FACES_PER_BATCH,
  maxExpansionWork: MAX_EXPANSION_WORK_PER_BATCH,
  maxSmoothWork: MAX_SMOOTH_WORK_PER_BATCH,
  maxConformWork: MAX_CONFORM_WORK_PER_BATCH,
}

/**
 * Commands the synchronous planner cannot run: Weld needs the cancellable
 * desktop worker path, so a preflight reports it as unsupported instead of
 * claiming a complete estimate.
 */
export const EDIT_BATCH_PREFLIGHT_WORKER_COMMAND_TYPES: ReadonlySet<string> =
  new Set(['weld-parts'])

/** Worker-only commands in first-command order. */
export function findEditBatchPreflightUnsupportedCommands(
  commands: readonly EditCommand[],
): EditBatchPreflightUnsupportedCommand[] {
  const unsupported: EditBatchPreflightUnsupportedCommand[] = []
  commands.forEach((command, index) => {
    if (EDIT_BATCH_PREFLIGHT_WORKER_COMMAND_TYPES.has(command.type)) {
      unsupported.push({ index, type: command.type, reason: 'worker-only' })
    }
  })
  return unsupported
}

/** One command with its stable envelope address. */
export interface AddressedEditBatchCommand {
  command: EditCommand
  /** Global zero-based command index across the whole envelope. */
  index: number
  /** Exact path prefix, e.g. `commands[2]` or `chunks[1].commands[3]`. */
  path: string
  /** Chunk index for a transaction envelope; null for a legacy batch. */
  chunkIndex: number | null
  /** Command index inside its chunk; null for a legacy batch. */
  chunkCommandIndex: number | null
}

/** Address a legacy single-batch command list. */
export function addressEditBatchCommands(
  commands: readonly EditCommand[],
): AddressedEditBatchCommand[] {
  return commands.map((command, index) => ({
    command,
    index,
    path: `commands[${index}]`,
    chunkIndex: null,
    chunkCommandIndex: null,
  }))
}

/**
 * Flatten ordered transaction chunks into one command list whose indices and
 * paths stay stable across chunk boundaries. Generated ids use the global
 * index, and issue paths keep the submitting chunk visible.
 */
export function addressEditBatchChunks(
  chunks: readonly EditBatchChunk[],
): AddressedEditBatchCommand[] {
  const addressed: AddressedEditBatchCommand[] = []
  chunks.forEach((chunk, chunkIndex) => {
    chunk.commands.forEach((command, chunkCommandIndex) => {
      const index = addressed.length
      addressed.push({
        command,
        index,
        path: `chunks[${chunkIndex}].commands[${chunkCommandIndex}]`,
        chunkIndex,
        chunkCommandIndex,
      })
    })
  })
  return addressed
}

/** Worker-only commands in first-command order, preserving envelope paths. */
export function findEditBatchPreflightUnsupportedAddressedCommands(
  addressed: readonly AddressedEditBatchCommand[],
): EditBatchPreflightUnsupportedCommand[] {
  const unsupported: EditBatchPreflightUnsupportedCommand[] = []
  for (const entry of addressed) {
    if (EDIT_BATCH_PREFLIGHT_WORKER_COMMAND_TYPES.has(entry.command.type)) {
      unsupported.push({
        index: entry.index,
        type: entry.command.type,
        reason: 'worker-only',
        path: `${entry.path}.type`,
      })
    }
  }
  return unsupported
}

/** Counts and decoded RGBA texture bytes for one document snapshot. */
export function countEditBatchPreflightDocument(
  document: ProjectDocument,
): EditBatchPreflightCounts {
  let faceCount = 0
  let vertexCount = 0
  for (const part of document.parts) {
    faceCount += part.mesh.faces.length
    vertexCount += part.mesh.vertices.length
  }
  let textureBytes = 0
  for (const texture of document.textures) {
    textureBytes += texture.width * texture.height * 4
  }
  return {
    partCount: document.parts.length,
    groupCount: document.groups.length,
    faceCount,
    vertexCount,
    clipCount: document.clips.length,
    textureCount: document.textures.length,
    materialCount: document.materials?.length ?? 0,
    textureBytes,
  }
}

/** Totals of the ids an applied batch would report as affected. */
export function countEditBatchPreflightAffected(
  affected: Required<Omit<EditBatchAffectedIds, 'paletteSkips'>> & Pick<EditBatchAffectedIds, 'paletteSkips'>,
): EditBatchPreflightAffectedCounts {
  return {
    partCount: affected.partIds.length,
    faceCount: affected.faceIds.length,
    groupCount: affected.groupIds.length,
    clipCount: affected.clipIds.length,
    textureCount: affected.textureIds.length,
    materialCount: affected.materialIds.length,
    cameraCount: affected.cameraIds.length,
    vertexCount: affected.vertexIds.length,
    sharedRigChanged: affected.sharedRigChanged,
  }
}

/** Expansion ledger totals, including the parts+faces+vertices work sum. */
export function countEditBatchPreflightExpansion(expansion: {
  generatedParts: number
  generatedFaces: number
  generatedVertices: number
}): EditBatchPreflightExpansion {
  return {
    generatedParts: expansion.generatedParts,
    generatedFaces: expansion.generatedFaces,
    generatedVertices: expansion.generatedVertices,
    work:
      expansion.generatedParts +
      expansion.generatedFaces +
      expansion.generatedVertices,
  }
}

/** Cost fields of a successful preflight, ready to spread into the result. */
export interface EditBatchPreflightCosts {
  before: EditBatchPreflightCounts
  planned: EditBatchPreflightCounts
  expansion: EditBatchPreflightExpansion
  modifierWork: number
  affected: EditBatchPreflightAffectedCounts
}

/** Build the published costs from the real planner's working document. */
export function buildEditBatchPreflightCosts(
  before: ProjectDocument,
  planned: ProjectDocument,
  affected: Required<Omit<EditBatchAffectedIds, 'paletteSkips'>> & Pick<EditBatchAffectedIds, 'paletteSkips'>,
  expansion: {
    generatedParts: number
    generatedFaces: number
    generatedVertices: number
  },
  modifierWork: number,
): EditBatchPreflightCosts {
  return {
    before: countEditBatchPreflightDocument(before),
    planned: countEditBatchPreflightDocument(planned),
    expansion: countEditBatchPreflightExpansion(expansion),
    modifierWork,
    affected: countEditBatchPreflightAffected(affected),
  }
}
