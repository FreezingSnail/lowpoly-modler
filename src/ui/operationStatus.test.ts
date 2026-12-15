import { describe, expect, it } from 'vitest'
import {
  activeOperationLabel,
  classifyOperationStatus,
  describeJoinWeldPanel,
  describeProjectChrome,
  operationFeedback,
} from './operationStatus'

const idle = {
  status: null,
  fileError: null,
  exportError: null,
  importError: null,
  savingProject: false,
  importing: false,
  exporting: false,
  weldBusy: false,
}

describe('project chrome', () => {
  it('shows the saved project name and state', () => {
    expect(
      describeProjectChrome({
        projectName: 'Manta Frigate',
        isDirty: false,
        savingProject: false,
      }),
    ).toEqual({
      name: 'Manta Frigate',
      tone: 'saved',
      stateLabel: 'Saved',
      label: 'Manta Frigate · Saved',
    })
  })

  it('shows unsaved changes while dirty, and Saving… while saving', () => {
    const dirty = describeProjectChrome({
      projectName: 'Manta Frigate',
      isDirty: true,
      savingProject: false,
    })
    expect(dirty.tone).toBe('unsaved')
    expect(dirty.label).toBe('Manta Frigate · Unsaved changes')
    const saving = describeProjectChrome({
      projectName: 'Manta Frigate',
      isDirty: true,
      savingProject: true,
    })
    expect(saving.tone).toBe('saving')
    expect(saving.stateLabel).toBe('Saving…')
  })

  it('falls back to Untitled project for a blank name', () => {
    expect(
      describeProjectChrome({
        projectName: '  ',
        isDirty: false,
        savingProject: false,
      }).name,
    ).toBe('Untitled project')
  })
})

describe('active operation', () => {
  it('reports each running job in priority order', () => {
    const none = {
      savingProject: false,
      importing: false,
      exporting: false,
      weldBusy: false,
    }
    expect(activeOperationLabel(none)).toBeNull()
    expect(activeOperationLabel({ ...none, weldBusy: true })).toBe(
      'Welding parts…',
    )
    expect(
      activeOperationLabel({ ...none, weldBusy: true, exporting: true }),
    ).toBe('Exporting…')
    expect(
      activeOperationLabel({ ...none, importing: true, exporting: true }),
    ).toBe('Importing model…')
    expect(
      activeOperationLabel({ ...none, savingProject: true, importing: true }),
    ).toBe('Saving project…')
  })
})

describe('status classification', () => {
  it('is Ready when there is no status', () => {
    expect(classifyOperationStatus(null)).toEqual({
      tone: 'idle',
      shortLabel: 'Ready',
      message: null,
    })
    expect(classifyOperationStatus(' ').tone).toBe('idle')
  })

  it('reads cancellations as cancelled, not failures', () => {
    const feedback = classifyOperationStatus('Weld cancelled · nothing changed')
    expect(feedback.tone).toBe('cancelled')
    expect(feedback.shortLabel).toBe('Cancelled')
    expect(feedback.message).toBe('Weld cancelled · nothing changed')
  })

  it('reads failures and stale discards as errors', () => {
    expect(classifyOperationStatus('Weld failed · boom · nothing changed').tone).toBe(
      'error',
    )
    expect(
      classifyOperationStatus(
        'Weld discarded · the project changed while welding · nothing applied',
      ).tone,
    ).toBe('error')
    expect(classifyOperationStatus('Could not save project file').tone).toBe('error')
    expect(classifyOperationStatus('Join Parts failed · nope').shortLabel).toBe(
      'Error',
    )
  })

  it('reads running operations as busy', () => {
    expect(classifyOperationStatus('Welding 3 parts into ArmBase…').tone).toBe(
      'busy',
    )
    expect(classifyOperationStatus('Importing model · checking files').tone).toBe(
      'busy',
    )
  })

  it('reads ordinary completions as success keeping the message', () => {
    const feedback = classifyOperationStatus(
      'Joined 2 parts into ArmBase · Cmd/Ctrl+Z to undo',
    )
    expect(feedback.tone).toBe('success')
    expect(feedback.message).toContain('Joined 2 parts')
  })
})

describe('operation feedback priority', () => {
  it('surfaces each recoverable error ahead of status and busy work', () => {
    expect(
      operationFeedback({ ...idle, importError: 'Import failed · bad glb' }),
    ).toEqual({
      tone: 'error',
      shortLabel: 'Error',
      message: 'Import failed · bad glb',
    })
    expect(
      operationFeedback({ ...idle, exportError: 'Could not export' }).message,
    ).toBe('Could not export')
    expect(
      operationFeedback({
        ...idle,
        fileError: 'Could not open project file',
        importError: 'Import failed · bad glb',
      }).message,
    ).toBe('Could not open project file')
  })

  it('shows the active job while busy, preferring a richer weld status', () => {
    expect(operationFeedback({ ...idle, savingProject: true })).toMatchObject({
      tone: 'busy',
      shortLabel: 'Working',
      message: 'Saving project…',
    })
    expect(
      operationFeedback({
        ...idle,
        weldBusy: true,
        status: 'Welding 3 parts into ArmBase…',
      }).message,
    ).toBe('Welding 3 parts into ArmBase…')
  })

  it('falls back to the classified last status when idle', () => {
    expect(operationFeedback(idle)).toEqual({
      tone: 'idle',
      shortLabel: 'Ready',
      message: null,
    })
    expect(
      operationFeedback({ ...idle, status: 'Weld cancelled · nothing changed' }),
    ).toMatchObject({ tone: 'cancelled', shortLabel: 'Cancelled' })
  })
})

describe('join/weld panel copy', () => {
  it('names scope, both destinations and both effects before running', () => {
    const copy = describeJoinWeldPanel({
      selectedCount: 3,
      joinDestinationName: 'ArmBase',
      weldDestinationName: 'HingeBase',
    })
    expect(copy.scopeLabel).toBe('3 parts selected')
    expect(copy.joinDestinationLabel).toBe('into ArmBase')
    expect(copy.weldDestinationLabel).toBe('into HingeBase')
    expect(copy.joinEffects).toContain('into ArmBase')
    expect(copy.joinEffects).toContain('paint stays on their faces')
    expect(copy.weldEffects).toContain('on HingeBase')
    expect(copy.weldEffects).toContain('bakes onto a new sheet')
    expect(copy.weldEffects).toContain('interior faces are dropped')
  })

  it('prompts for a selection and a destination when nothing is chosen', () => {
    const copy = describeJoinWeldPanel({
      selectedCount: 1,
      joinDestinationName: null,
      weldDestinationName: null,
    })
    expect(copy.scopeLabel).toContain('select two or more')
    expect(copy.joinDestinationLabel).toBe('no destination chosen')
    expect(copy.weldDestinationLabel).toBe('no destination chosen')
    expect(copy.joinEffects).toContain('the destination')
    expect(copy.weldEffects).toContain('the destination')
  })
})
