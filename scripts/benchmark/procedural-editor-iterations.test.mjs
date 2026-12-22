import { describe, expect, it } from 'vitest'
import { runAllEditorIterations } from './procedural-editor-iterations.mjs'

describe('procedural local EditorSession iteration harness', () => {
  it('runs one cold and five warm first-build/revision iterations for all three fixtures', async () => {
    const report = await runAllEditorIterations()
    expect(report.runs).toHaveLength(18)
    for (const caseId of ['crate', 'miner', 'articulated-vehicle']) {
      const rows = report.runs.filter(run => run.caseId === caseId)
      expect(rows.filter(run => run.temperature === 'cold')).toHaveLength(1)
      expect(rows.filter(run => run.temperature === 'warm')).toHaveLength(5)
      expect(rows.every(run => run.revision.previewReadOnly && run.revision.appliedOnce && run.revision.savedAndReopened && run.revision.undoRedo && run.revision.identicalRerunNoOp && run.revision.divergentConflictBlocked)).toBe(true)
    }
    expect(report.unsupported).toContain('Codex debug host')
    expect(report.runs.filter(run => run.caseId === 'articulated-vehicle').every(run => run.revision.vehicleAnimationPreserved)).toBe(true)
  })
})
