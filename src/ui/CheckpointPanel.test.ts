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

  it('shows recent named history with the current position, and undo moves it', () => {
    const session = new EditorSession(createSampleDocument())
    const rename = (suffix: string) => (d: (typeof session)['document']) => ({
      ...d,
      name: `${d.name}${suffix}`,
    })
    session.apply(rename(' A'), 'Move ring')
    session.apply(rename(' B'), 'Paint wall')

    let html = renderToStaticMarkup(createElement(CheckpointPanel, { session }))
    expect(html).toContain('data-history-labels')
    expect(html).toContain('Move ring')
    expect(html).toContain('Paint wall')
    expect(html).toContain('data-history-current')
    expect(html).toContain('· current')

    session.undo()
    html = renderToStaticMarkup(createElement(CheckpointPanel, { session }))
    expect(html).toContain('Paint wall')
    expect(html).toContain('· redo')
    // Current marker stays on the last applied entry (Move ring).
    const currentAt = html.indexOf('data-history-current')
    expect(currentAt).toBeGreaterThan(-1)
    expect(html.indexOf('Move ring')).toBeLessThan(html.indexOf('Paint wall'))
  })

  it('shows only the last 8 history entries when there are more (slice)', () => {
    const session = new EditorSession(createSampleDocument())
    for (let i = 1; i <= 10; i += 1) {
      session.apply(
        (d) => ({ ...d, name: `${d.name} x` }),
        `Edit ${i}`,
      )
    }
    const html = renderToStaticMarkup(createElement(CheckpointPanel, { session }))
    expect(html.match(/data-history-label=""/g)).toHaveLength(8)
    expect(html).not.toContain('Edit 1<')
    expect(html).not.toContain('>Edit 2')
    expect(html).toContain('Edit 3')
    expect(html).toContain('Edit 10')
    // Current marker sits on the tip <li>: after Edit 3, before Edit 10 text.
    expect(html.indexOf('data-history-current')).toBeGreaterThan(
      html.indexOf('Edit 3'),
    )
    expect(html.indexOf('data-history-current')).toBeLessThan(
      html.indexOf('Edit 10'),
    )
  })

  it('renders the empty state', () => {
    const session = new EditorSession(createSampleDocument())
    const html = renderToStaticMarkup(
      createElement(CheckpointPanel, { session }),
    )
    expect(html).toContain('No checkpoints in this session yet.')
  })
})
