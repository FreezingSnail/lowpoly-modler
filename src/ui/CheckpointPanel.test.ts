import { createElement } from 'react'
import { describe, expect, it } from 'vitest'
import { renderToStaticMarkup } from 'react-dom/server'
import { createSampleDocument } from '../editor/document.fixtures'
import { EditorSession, MAX_SESSION_CHECKPOINTS } from '../editor/session'
import CheckpointPanel from './CheckpointPanel'

describe('CheckpointPanel', () => {
  it('makes the session lifetime and capacity visible', () => {
    const session = new EditorSession(createSampleDocument())
    session.createCheckpoint('Ring before detail')

    const html = renderToStaticMarkup(
      createElement(CheckpointPanel, { session }),
    )
    expect(html).toContain('Session only')
    expect(html).toContain('cleared when another project opens')
    expect(html).toContain('Ring before detail')
    expect(html).toContain(`1 of ${MAX_SESSION_CHECKPOINTS} used`)
    expect(html).toContain('data-checkpoint-restore')
    expect(html).toContain('data-checkpoint-remove')
  })

  it('renders the empty state', () => {
    const session = new EditorSession(createSampleDocument())
    const html = renderToStaticMarkup(
      createElement(CheckpointPanel, { session }),
    )
    expect(html).toContain('No checkpoints in this session yet.')
  })
})
