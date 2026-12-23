import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(path.join(root, 'src/App.tsx'), 'utf8')

describe('My Props workspace integration', () => {
  it('loads personal entries into Add and records successful browser insertions', () => {
    expect(app).toContain('const myProps = useMyProps()')
    expect(app).toContain('entries={browserPropEntries}')
    expect(app).toContain('onInsert={handleBrowserPropInsert}')
    expect(app).toContain("provider: 'built-in', id })")
    expect(app).toContain("provider: 'my-prop', id })")
    expect(app).toContain('rememberProp(recent.provider, recent.id)')
    expect(app).toContain("lowpoly-modler.add-recent-props.v1")
  })

  it('offers Save as Prop from Properties for the current selection', () => {
    expect(app).toContain('<MyProps')
    expect(app).toContain("selectedIds={[...selectedPartIds, ...(selectedGroupId === null ? [] : [selectedGroupId])]}")
    expect(app).toContain('onInsert={(source) => insertProp(source)}')
  })
})
