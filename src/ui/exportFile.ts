/**
 * Thin browser adapter for GLB downloads.
 *
 * The exporter owns GLB correctness; this module only moves the finished
 * bytes from `exportProjectGlb` into a browser download. No scene building or
 * format work happens here.
 */

import type { ProjectDocument } from '../editor/document'
import { exportProjectGlb } from '../export/exportGlb'
import { downloadFileName } from './projectFile'

export const GLB_FILE_EXTENSION = '.glb'

/** Build a safe `.glb` download name from the project's display name. */
export function glbFileName(projectName: string): string {
  return downloadFileName(projectName, GLB_FILE_EXTENSION)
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

/** Export the active project and save the result as a `.glb` download. */
export async function exportProjectGlbFile(
  project: ProjectDocument,
): Promise<ExportedGlbFile> {
  const bytes = await exportProjectGlb(project)
  const filename = glbFileName(project.name)
  downloadGlbBytes(bytes, filename)
  return { filename, bytes }
}
