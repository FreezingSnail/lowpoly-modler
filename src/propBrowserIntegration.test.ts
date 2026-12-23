import { readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const app = readFileSync(path.join(root, 'src/App.tsx'), 'utf8')

describe('My Props workspace integration', () => {
  it('keeps the shared Add browser reachable from populated Scene and Find commands', () => {
    expect(app).toContain('data-scene-add-prop=""')
    expect(app).toContain('data-open-add-browser=""')
    expect(app).toContain("aliases: ['add', 'library', 'props', 'premade', 'compendium']")
    expect(app).toContain('addOpenerRef.current?.focus()')
    expect(app).toContain('onClose={() => setAddOpen(false)}')
  })

  it('browses other workspaces without writing and resumes only after a guarded Build transition', () => {
    expect(app).toContain('const browserBrowseOnly = workspaceState.workspace !== \'model\' || editorMode !== \'object\'')
    expect(app).toContain('pendingBrowserSwitchRef.current = browserBrowseSelection')
    expect(app).toContain('(addOpen || browserTransitionActive || (keepAddBrowserOpen && propPlacement.ghost !== null))')
    expect(app).toContain("applyWorkspaceAction({ type: 'select-model-submode', submode: 'object' })")
    expect(app).toContain('pending.generation !== projectLifecycle.generation')
    expect(app).toContain('session.isEditing')
    expect(app).toContain('onChooseForBuild={chooseBrowserEntryForBuild}')
  })

  it('loads personal entries into Add and records successful browser insertions', () => {
    expect(app).toContain('const myProps = useMyProps()')
    expect(app).toContain('entries={browserPropEntries}')
    expect(app).toContain('onInsertEntry={handleBrowserEntryInsert}')
    expect(app).toContain("provider: 'built-in', id: entry.id })")
    expect(app).toContain("provider: 'my-prop', id: entry.id })")
    expect(app).toContain('rememberProp(recent.provider, recent.id)')
    expect(app).toContain("lowpoly-modler.add-recent-props.v1")
    expect(app).toContain('projectLifecycle.isGenerationCurrent(generation)')
  })

  it('retains browser context and hides Place while preserving pinned placement', () => {
    for (const marker of [
      'const [browserQuery, setBrowserQuery]',
      'const [browserCategory, setBrowserCategory]',
      'const [browserFocusKey, setBrowserFocusKey]',
      'const [browserGridScrollTop, setBrowserGridScrollTop]',
      'const [keepAddBrowserOpen, setKeepAddBrowserOpen]',
      'restoreBrowserAfterPlacementRef.current = addOpen && keepAddBrowserOpen',
      'recentlyAddedName={recentlyAddedPropName}',
    ]) expect(app).toContain(marker)
  })

  it('loads personal previews only on visible cards and keys them by saved revision', () => {
    const myProps = readFileSync(path.join(root, 'src/ui/MyProps.tsx'), 'utf8')
    expect(myProps).not.toContain('getPropThumbnail')
    expect(myProps).toContain('setEntries(active.map(personalPropBrowserEntry))')
    expect(myProps).toContain('revision: row.revision')
    expect(app).toContain('previewGeneration={projectLifecycle.generation}')
    expect(app).toContain('`personal-revision-${entry.revision ?? 0}`')
    expect(app).toContain('myProps.load(entry.id).then((source)')
    const browser = readFileSync(path.join(root, 'src/ui/PropBrowser.tsx'), 'utf8')
    expect(browser).toContain('root: grid, rootMargin: \'80px\'')
    expect(browser).toContain('if (active && thumbnail)')
    expect(browser).toContain('active = false; observer.disconnect(); queue.length = 0')
    expect(browser).toContain('props.previewGeneration')
    expect(browser).toContain('props.category, props.visible')
  })

  it('offers Save as Prop from Properties for the current selection', () => {
    expect(app).toContain('<MyProps')
    expect(app).toContain("selectedIds={[...selectedPartIds, ...(selectedGroupId === null ? [] : [selectedGroupId])]}")
    expect(app).toContain('onInsert={(source) => insertProp(source)}')
  })
})
