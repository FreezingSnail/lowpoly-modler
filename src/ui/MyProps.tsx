import { useCallback, useEffect, useState, type ChangeEvent } from 'react'
import type { ProjectDocument } from '../editor/document'
import { capturePropFragment } from '../editor/propFragment'
import type { PropBrowserEntry } from './PropBrowser'
import { captureNativeProp, checkPropLibrary, exportNativeProp, exportSessionProp, getPropThumbnail, importPropBackup, listProps, listSessionProps, loadPropDocument, loadSessionProp, moveToTrash, purgeProp, purgeSessionProp, renameProp, replaceProp, replaceSessionProp, restoreFromTrash, saveProp, saveSessionProp, setFavorite, setCollections, updateSessionProp, type StoredPropMetadata } from '../storage/propLibrary'
import './MyProps.css'
import { exportPropCollectionPack, importPropCollectionPack } from '../storage/propPacks'

export interface MyPropsProps {
  document: ProjectDocument
  selectedIds: string[]
  onInsert: (source: ProjectDocument) => void
  onStatus: (text: string) => void
}

export function useMyProps() {
  const [entries, setEntries] = useState<PropBrowserEntry[]>([])
  const [loaded, setLoaded] = useState(false)
  const load = useCallback(async (id: string) => { try { return await loadPropDocument(id) } catch { return loadSessionProp(id) } }, [])
  const refresh = useCallback(async () => {
    try {
      let rows: StoredPropMetadata[]
      try { rows = await listProps() } catch { rows = listSessionProps() }
      const active = rows.filter((row) => !row.trashedAt)
      const mapped: PropBrowserEntry[] = []
      for (let start = 0; start < active.length; start += 2) {
        const chunk = await Promise.all(active.slice(start, start + 2).map(async (row) => {
          let thumbnail: string | undefined
          try { thumbnail = await getPropThumbnail(row.id) } catch { /* Placeholder keeps insertion usable. */ }
          return { id: row.id, name: row.name, category: 'My Props', tags: row.tags, favorite: row.favorite, thumbnail }
        }))
        mapped.push(...chunk)
      }
      setEntries(mapped)
      setLoaded(true)
    } catch { setEntries([]); setLoaded(true) }
  }, [])
  useEffect(() => { void refresh() }, [refresh])
  return { entries, load, refresh, loaded }
}

export default function MyProps({ document, selectedIds, onInsert, onStatus }: MyPropsProps) {
  const { refresh, load } = useMyProps()
  const [open, setOpen] = useState(false)
  const [rows, setRows] = useState<StoredPropMetadata[]>([])
  const [trash, setTrash] = useState<StoredPropMetadata[]>([])
  const [name, setName] = useState('')
  const [tags, setTags] = useState('')
  const [error, setError] = useState('')
  const refreshRows = async () => {
    try { const [active, deleted] = await Promise.all([listProps(), listProps({}, true)]); setRows(active); setTrash(deleted.filter((row) => row.trashedAt !== undefined)); setError('') }
    catch { const session = listSessionProps(); setRows(session.filter((row) => !row.trashedAt)); setTrash(session.filter((row) => row.trashedAt !== undefined)); setError('Session only: props disappear when Modler closes unless you export a backup.') }
  }
  useEffect(() => { if (open) void refreshRows() }, [open])
  const save = async () => {
    try {
      const capture = capturePropFragment(document, selectedIds, { name: name || 'My Prop', tags: tags.split(',') })
      const omitted = capture.warnings.join(' ')
      try { await saveProp(capture); onStatus(`Saved ${capture.metadata.name} to My Props on this device. ${omitted}`) }
      catch { saveSessionProp(capture); onStatus(`Saved ${capture.metadata.name} for this session only. Export a backup to keep it. ${omitted}`) }
      await refreshRows(); await refresh(); setName(''); setTags('')
    } catch (reason) { setError(reason instanceof Error ? reason.message : 'Could not save prop.') }
  }
  const importFile = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0]; if (!file) return
    try {
      const bytes = new Uint8Array(await file.arrayBuffer())
      let message = 'Prop backup imported.'
      if (file.name.toLowerCase().endsWith('.lowpoly')) {
        const capture = captureNativeProp(bytes, file.name.replace(/\.lowpoly$/i, ''))
        try { await saveProp(capture); message = `Imported ${capture.metadata.name}. ${capture.warnings.join(' ')}` }
        catch { saveSessionProp(capture); message = `Imported ${capture.metadata.name} for this session only. Export a backup to keep it. ${capture.warnings.join(' ')}` }
      } else if (new TextDecoder().decode(bytes.slice(0, 128)).includes('lowpoly-prop-pack')) {
        const result = await importPropCollectionPack(bytes)
        message = `Imported collection ${result.collection.name} (${result.entries.length} props).`
      } else await importPropBackup(bytes)
      await refreshRows(); await refresh(); onStatus(message)
    }
    catch (reason) { setError(reason instanceof Error ? reason.message : 'Backup import failed.') }
    event.target.value = ''
  }
  const download = async (id: string) => {
    let bytes: Uint8Array; let extension = '.lowpoly'; let type = 'application/octet-stream'
    try { bytes = await exportNativeProp(id) } catch { bytes = exportSessionProp(id); extension = '.lowpoly-prop.json'; type = 'application/json' }
    const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer; const url = URL.createObjectURL(new Blob([buffer], { type })); const anchor = window.document.createElement('a'); anchor.href = url; anchor.download = `${id}${extension}`; anchor.click(); URL.revokeObjectURL(url)
  }
  const capability = async () => { const state = await checkPropLibrary(); onStatus(state.message) }
  return <div className="my-props">
    <button type="button" onClick={() => { setOpen(true); void capability() }}>Manage My Props</button>
    {open && <div className="my-props__backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setOpen(false) }}><section className="my-props__dialog" role="dialog" aria-modal="true" aria-labelledby="my-props-title">
      <header><h2 id="my-props-title">My Props</h2><button type="button" onClick={() => setOpen(false)}>Close</button></header>
      <section aria-label="Save selection as prop"><h3>Save as Prop</h3><label>Name<input value={name} onChange={(event) => setName(event.target.value)} placeholder="My Prop" /></label><label>Tags, separated by commas<input value={tags} onChange={(event) => setTags(event.target.value)} /></label><button type="button" disabled={!selectedIds.length} onClick={() => void save()}>Save selected parts</button></section>
      <label className="my-props__import">Import prop or backup<input type="file" accept="application/json,.json,.lowpoly" onChange={(event) => void importFile(event)} /></label>
      <button type="button" onClick={async () => { const id = window.prompt('Collection ID to export'); if (!id) return; const collectionName = window.prompt('Collection name', id); if (!collectionName) return; try { const bytes = await exportPropCollectionPack({ id, name: collectionName }); const buffer = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer; const url = URL.createObjectURL(new Blob([buffer], { type: 'application/json' })); const anchor = window.document.createElement('a'); anchor.href = url; anchor.download = `${id}.lowpoly-prop-pack.json`; anchor.click(); URL.revokeObjectURL(url) } catch (reason) { setError(reason instanceof Error ? reason.message : 'Collection export failed.') } }}>Export collection pack</button>
      <ul>{rows.map((row) => <li key={row.id}><strong>{row.name}</strong><span>{row.tags.join(', ')}</span><button type="button" onClick={async () => { try { onInsert(await load(row.id)) } catch (reason) { setError(String(reason)) } }}>Insert</button><button type="button" aria-pressed={row.favorite} onClick={async () => { try { await setFavorite(row.id, row.revision, !row.favorite) } catch { updateSessionProp(row.id, row.revision, { favorite: !row.favorite }) }; await refreshRows(); await refresh() }}>{row.favorite ? 'Unfavorite' : 'Favorite'}</button><button type="button" onClick={() => void download(row.id)}>Export</button><button type="button" onClick={async () => { const values = window.prompt('Collections, separated by commas', row.collectionIds.join(', ')); if (values === null) return; const collectionIds = values.split(',').map((value) => value.trim()).filter(Boolean); try { await setCollections(row.id, row.revision, collectionIds) } catch { updateSessionProp(row.id, row.revision, { collectionIds }) }; await refreshRows(); await refresh() }}>Collections</button><button type="button" disabled={!selectedIds.length} onClick={async () => { if (!window.confirm(`Replace ${row.name} with the current selection? Earlier scene copies will not change.`)) return; try { const capture = capturePropFragment(document, selectedIds, { id: row.id, name: row.name, tags: row.tags }); try { await replaceProp(row.id, row.revision, capture) } catch { replaceSessionProp(row.id, row.revision, capture) }; await refreshRows(); await refresh(); onStatus(`Replaced ${row.name}. Existing scene copies are unchanged.`) } catch (reason) { setError(reason instanceof Error ? reason.message : 'Replacement failed.') } }}>Replace from selection</button><button type="button" onClick={async () => { try { await moveToTrash(row.id, row.revision) } catch { updateSessionProp(row.id, row.revision, { trashedAt: Date.now() }) }; await refreshRows(); await refresh() }}>Trash</button><button type="button" onClick={async () => { const nextName = window.prompt('Prop name', row.name); if (nextName === null) return; const nextTags = window.prompt('Tags, separated by commas', row.tags.join(', ')); if (nextTags === null) return; try { await renameProp(row.id, row.revision, nextName, nextTags.split(',')) } catch { updateSessionProp(row.id, row.revision, { name: nextName.trim(), tags: nextTags.split(',').map((tag) => tag.trim()).filter(Boolean) }) }; await refreshRows(); await refresh() }}>Edit details</button></li>)}</ul>
      {trash.length > 0 && <section aria-label="Trash"><h3>Trash</h3>{trash.map((row) => <p key={row.id}>{row.name} <button type="button" onClick={async () => { try { await restoreFromTrash(row.id, row.revision) } catch { updateSessionProp(row.id, row.revision, { trashedAt: undefined }) }; await refreshRows(); await refresh() }}>Restore</button><button type="button" onClick={async () => { try { await purgeProp(row.id, row.revision) } catch { purgeSessionProp(row.id, row.revision) }; await refreshRows() }}>Delete forever</button></p>)}</section>}
      {error && <p role="alert">{error}</p>}
    </section></div>}
  </div>
}
