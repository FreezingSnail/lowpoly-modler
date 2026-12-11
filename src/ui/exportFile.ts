/**
 * Thin browser adapter for GLB downloads.
 *
 * The exporter owns GLB correctness; this module only moves the finished
 * bytes from `exportProjectGlb` into a browser download. No scene building or
 * format work happens here.
 */

import type { ProjectDocument } from '../editor/document'
import { exportProjectGlb } from '../export/exportGlb'
import type {
  ExportProjectGlbOptions,
  GlbExportMode,
} from '../export/sharedRigExport'
import { downloadFileName } from './projectFile'

export const GLB_FILE_EXTENSION = '.glb'

/**
 * Documented filename suffix per export mode: the bundled model keeps the
 * historic `<project>.glb`, model-only adds `-model`, and an animation
 * library adds `-animations`.
 */
const GLB_MODE_FILENAME_SUFFIX: Readonly<Record<GlbExportMode, string>> = {
  'model-with-animations': '',
  'model-only': '-model',
  'animation-library': '-animations',
}

/**
 * Build a safe `.glb` download name from the project's display name.
 *
 * Called without a mode it keeps the pre-rig bundled name (the existing
 * scripting export interface depends on that), so
 * `glbFileName(document.name)` is unchanged for bundled exports.
 */
export function glbFileName(
  projectName: string,
  mode: GlbExportMode = 'model-with-animations',
): string {
  const suffix = GLB_MODE_FILENAME_SUFFIX[mode] ?? ''
  return downloadFileName(projectName, `${suffix}${GLB_FILE_EXTENSION}`)
}

/** Save GLB bytes as a download without touching the project document. */
export function downloadGlbBytes(
  bytes: ArrayBuffer,
  filename: string,
): void {
  const url = URL.createObjectURL(
    new Blob([bytes], { type: 'model/gltf-binary' }),
  )
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.append(anchor)
  anchor.click()
  anchor.remove()
  URL.revokeObjectURL(url)
}

export interface ExportedGlbFile {
  filename: string
  bytes: ArrayBuffer
}

/**
 * Export the active project and save the result as a `.glb` download.
 *
 * `options` selects one of the three GLB shapes (bundled default, model
 * only, or an animation library with `clipIds`) and is forwarded unchanged
 * to the shared exporter, so web downloads run exactly the validation and
 * produce exactly the bytes the desktop save path produces. The exporter
 * runs before any download starts, so a rejected export (for example an
 * ineligible library selection) never saves a partial file. Only the
 * committed document is read: staged viewport poses live outside it and
 * cannot affect the rest model or the exported keys.
 */
export async function exportProjectGlbFile(
  project: ProjectDocument,
  options: ExportProjectGlbOptions = {},
): Promise<ExportedGlbFile> {
  const bytes = await exportProjectGlb(project, options)
  const filename = glbFileName(project.name, options.mode)
  downloadGlbBytes(bytes, filename)
  return { filename, bytes }
}
