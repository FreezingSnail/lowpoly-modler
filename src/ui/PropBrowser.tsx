import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  ROUND_PRIMITIVE_SEGMENT_VALUES,
  isRoundPrimitiveKind,
  type PrimitiveKind,
  type RoundPrimitiveSegments,
} from '../editor/primitives'
import './PropBrowser.css'
import WheelOptionsPanel from './WheelOptionsPanel'
import type { WheelOptions } from '../editor/configurableWheel'

export interface PropBrowserEntry {
  readonly id: string
  readonly name: string
  readonly category: string
  readonly tags: readonly string[]
  readonly thumbnail?: string
  readonly motionDescription?: string
  readonly provider?: 'built-in' | 'my-prop'
  readonly revision?: number
  readonly favorite?: boolean
  readonly recent?: boolean
}

export interface PropBrowserProps {
  readonly primitiveOptions: ReadonlyArray<{ readonly kind: PrimitiveKind; readonly label: string }>
  readonly addSegments: RoundPrimitiveSegments
  readonly addSmoothShading: boolean
  readonly setAddSegments: (value: RoundPrimitiveSegments) => void
  readonly setAddSmoothShading: (value: boolean) => void
  readonly handleAdd: (kind: PrimitiveKind, label: string) => void
  readonly onClose: () => void
  readonly entries?: ReadonlyArray<PropBrowserEntry>
  readonly onInsert?: (id: string) => void
  readonly onPlace?: (id: string) => void
  readonly onInsertEntry?: (entry: PropBrowserEntry) => void
  readonly onPlaceEntry?: (entry: PropBrowserEntry) => void
  readonly onPlaceWheel?: (options: WheelOptions) => void
  readonly browseOnly?: boolean
  readonly selectedBrowseId?: string | null
  readonly selectedBrowseKey?: string | null
  readonly onChooseForBuild?: (entry: PropBrowserEntry) => void
  readonly onSwitchToBuild?: () => void
  readonly switchBlockedReason?: string | null
  readonly query?: string
  readonly category?: string
  readonly onQueryChange?: (query: string) => void
  readonly onCategoryChange?: (category: string) => void
  readonly onFocusKeyChange?: (key: string | null) => void
  readonly onGridScrollChange?: (scrollTop: number) => void
  readonly focusKey?: string | null
  readonly gridScrollTop?: number
  readonly keepOpen?: boolean
  readonly onKeepOpenChange?: (keep: boolean) => void
  readonly recentlyAddedName?: string | null
  readonly onFrameAddedProp?: () => void
  readonly visible?: boolean
  readonly previewRevision?: string
  readonly previewGeneration?: number
  readonly onLoadThumbnail?: (entry: PropBrowserEntry) => Promise<string | null> | string | null
}

export function filterPropBrowserEntries(entries: ReadonlyArray<PropBrowserEntry>, category: string, needle: string): PropBrowserEntry[] {
  const query = needle.trim().toLocaleLowerCase()
  return entries.filter((entry) =>
    (category === 'All' || entry.category === category ||
      (category === 'Built-in' && entry.provider === 'built-in') ||
      (category === 'My Props' && entry.provider === 'my-prop') ||
      (category === 'Favorites' && entry.favorite) ||
      (category === 'Recent' && entry.recent)) &&
    (!query || [entry.name, entry.category, ...entry.tags].join(' ').toLocaleLowerCase().includes(query)),
  )
}

export function thumbnailFallbackAfterError(
  currentSrc: string | null,
  fallbackSrc: string | undefined,
  alreadyUsedFallback: boolean,
): string | null {
  return fallbackSrc && !alreadyUsedFallback && currentSrc !== fallbackSrc ? fallbackSrc : null
}

export function propBrowserThumbnailKey(entry: PropBrowserEntry, previewRevision = '0'): string {
  return `${entry.provider ?? 'built-in'}:${entry.id}:r${entry.revision ?? 0}:${previewRevision}:svg-v1`
}

export function withBoundedThumbnailOverride(
  current: ReadonlyMap<string, string>,
  key: string,
  thumbnail: string,
  limit = 64,
): ReadonlyMap<string, string> {
  const next = new Map(current)
  next.delete(key)
  next.set(key, thumbnail)
  while (next.size > limit) next.delete(next.keys().next().value!)
  return next
}

export default function PropBrowser(props: PropBrowserProps) {
  const [localQuery, setLocalQuery] = useState('')
  const [localCategory, setLocalCategory] = useState('All')
  const [thumbnailOverrides, setThumbnailOverrides] = useState<ReadonlyMap<string, string>>(() => new Map())
  const thumbnailOverridesRef = useRef(thumbnailOverrides)
  thumbnailOverridesRef.current = thumbnailOverrides
  const query = props.query ?? localQuery
  const category = props.category ?? localCategory
  const setQuery = props.onQueryChange ?? setLocalQuery
  const setCategory = props.onCategoryChange ?? setLocalCategory
  const gridRef = useRef<HTMLDivElement>(null)
  const categories = useMemo(() => [...new Set(['All', 'Basic shapes', 'Built-in', 'My Props', 'Favorites', 'Recent', ...(props.entries ?? []).map((entry) => entry.category)])], [props.entries])
  const needle = query.trim().toLocaleLowerCase()
  const entries = filterPropBrowserEntries(props.entries ?? [], category, needle)
  const primitives = props.primitiveOptions.filter(({ kind, label }) =>
    (!needle || `${label} ${kind}`.toLocaleLowerCase().includes(needle)) && (category === 'All' || category === 'Basic shapes'),
  )
  useLayoutEffect(() => {
    if (props.visible === false) return
    const grid = gridRef.current
    if (!grid) return
    grid.scrollTop = props.gridScrollTop ?? 0
    if (props.focusKey) {
      const target = [...grid.querySelectorAll<HTMLElement>('[data-prop-key]')]
        .find((candidate) => candidate.dataset.propKey === props.focusKey)
      target?.focus()
    }
  }, [props.visible, props.focusKey])
  useLayoutEffect(() => {
    const grid = gridRef.current
    const load = props.onLoadThumbnail
    if (!grid || !load || props.visible === false) return
    let active = true
    let running = 0
    const queue: PropBrowserEntry[] = []
    const requested = new Set<string>()
    const revision = props.previewRevision ?? '0'
    const requestKey = (entry: PropBrowserEntry) => propBrowserThumbnailKey(entry, revision)
    const pump = () => {
      while (active && running < 2 && queue.length > 0) {
        const entry = queue.shift()!
        const key = requestKey(entry)
        running += 1
        Promise.resolve().then(() => load(entry)).then((thumbnail) => {
          if (active && thumbnail) setThumbnailOverrides((current) => withBoundedThumbnailOverride(current, key, thumbnail))
        }).catch(() => { /* Catalog fallback stays available when a preview fails. */ })
          .finally(() => { requested.delete(key); running -= 1; pump() })
      }
    }
    const request = (entry: PropBrowserEntry) => {
      const key = requestKey(entry)
      if (requested.has(key) || thumbnailOverridesRef.current.has(key)) return
      requested.add(key)
      queue.push(entry)
      pump()
    }
    const cards = [...grid.querySelectorAll<HTMLElement>('[data-prop-card]')]
    if (typeof IntersectionObserver === 'undefined') {
      const visible = grid.getBoundingClientRect()
      for (const card of cards) {
        const bounds = card.getBoundingClientRect()
        if (bounds.bottom <= visible.top || bounds.top >= visible.bottom || bounds.right <= visible.left || bounds.left >= visible.right) continue
        const entry = props.entries?.find((candidate) => candidate.id === card.dataset.propCard && (candidate.provider ?? 'built-in') === card.dataset.propProvider)
        if (entry) request(entry)
      }
      return () => { active = false }
    }
    const observer = new IntersectionObserver((records) => {
      for (const record of records) {
        if (!record.isIntersecting) continue
        const card = record.target as HTMLElement
        const entry = props.entries?.find((candidate) => candidate.id === card.dataset.propCard && (candidate.provider ?? 'built-in') === card.dataset.propProvider)
        if (entry) request(entry)
      }
    }, { root: grid, rootMargin: '80px' })
    cards.forEach((card) => observer.observe(card))
    return () => { active = false; observer.disconnect(); queue.length = 0 }
  }, [props.entries, props.onLoadThumbnail, props.previewRevision, props.previewGeneration, props.query, props.category, props.visible])
  const clearFilters = () => { setQuery(''); setCategory('All') }
  return <section className="prop-browser" role="dialog" aria-label={props.browseOnly ? 'Browse props' : 'Add to scene'} data-prop-browser="">
    <header className="prop-browser__header"><h2>{props.browseOnly ? 'Browse props' : 'Add to scene'}</h2><button type="button" aria-label="Close Add browser" onClick={props.onClose}>Close</button></header>
    {props.browseOnly && <p className="prop-browser__browse-note">Browsing does not change the scene. Choose an item, then switch to Build to add or place it.</p>}
    <div className="prop-browser__search-row">
      <label className="prop-browser__search">Search<input type="search" autoFocus={!props.focusKey} value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search shapes and props" /></label>
      {(query !== '' || category !== 'All') && <button type="button" className="prop-browser__clear-filters" onClick={clearFilters}>Clear filters</button>}
    </div>
    <div className="prop-browser__categories" aria-label="Categories">{categories.map((item) => <button key={item} type="button" aria-pressed={category === item} onClick={() => setCategory(item)}>{item}</button>)}</div>
    {primitives.some(({ kind }) => isRoundPrimitiveKind(kind)) && <details className="prop-browser__options"><summary>Round shape options</summary>
      <label>Sides<select aria-label="Round shape sides" value={props.addSegments} onChange={(event) => props.setAddSegments(Number(event.target.value) as RoundPrimitiveSegments)}>{ROUND_PRIMITIVE_SEGMENT_VALUES.map((value) => <option key={value} value={value}>{value}</option>)}</select></label>
      <label><input type="checkbox" checked={props.addSmoothShading} onChange={(event) => props.setAddSmoothShading(event.target.checked)} /> Smooth shading</label>
    </details>}
    <div ref={gridRef} className="prop-browser__grid" aria-live="polite" onScroll={(event) => props.onGridScrollChange?.(event.currentTarget.scrollTop)}>
      {primitives.map(({ kind, label }) => <button className="prop-browser__card" key={kind} type="button" data-prop-key={`primitive:${kind}`} onFocus={() => props.onFocusKeyChange?.(`primitive:${kind}`)} disabled={props.browseOnly} title={props.browseOnly ? 'Switch to Build to add basic shapes' : undefined} onClick={() => props.handleAdd(kind, label)}><span className={`prop-browser__silhouette prop-browser__silhouette--${kind}`} aria-hidden="true" />{label}</button>)}
      {entries.map((entry) => {
        const key = `${entry.provider ?? 'built-in'}:${entry.id}`
        const thumbnail = thumbnailOverrides.get(propBrowserThumbnailKey(entry, props.previewRevision ?? '0')) ?? entry.thumbnail
        const selected = (props.selectedBrowseKey ?? props.selectedBrowseId) === key || props.selectedBrowseId === entry.id
        return <div className="prop-browser__card" key={key} data-prop-card={entry.id} data-prop-provider={entry.provider ?? 'built-in'}>
          <button type="button" data-prop-key={key} onFocus={() => props.onFocusKeyChange?.(key)} className={`prop-browser__card-add${selected ? ' prop-browser__card-add--selected' : ''}`} aria-pressed={props.browseOnly ? selected : undefined} onClick={() => props.browseOnly ? props.onChooseForBuild?.(entry) : props.onInsertEntry ? props.onInsertEntry(entry) : props.onInsert?.(entry.id)}>
            {thumbnail && <img src={thumbnail} alt="" onError={(event) => {
              const image = event.currentTarget
              const fallback = thumbnailFallbackAfterError(image.getAttribute('src'), entry.thumbnail, image.dataset.usedFallback === 'true')
              if (fallback) {
                image.dataset.usedFallback = 'true'
                image.src = fallback
              } else {
                image.hidden = true
                const silhouette = image.nextElementSibling
                if (silhouette instanceof HTMLElement) silhouette.hidden = false
              }
            }} />}
            <span className="prop-browser__silhouette" aria-hidden="true" hidden={Boolean(thumbnail)} />
            <span className="prop-browser__card-copy"><span>{entry.name}{entry.favorite && <span aria-label="Favorite"> ★</span>}</span>{entry.motionDescription && <small>{entry.motionDescription}</small>}</span>
          </button>
          {(props.onPlaceEntry || props.onPlace) && !props.browseOnly && <button type="button" className="prop-browser__card-place" onClick={() => props.onPlaceEntry ? props.onPlaceEntry(entry) : props.onPlace?.(entry.id)}>Place</button>}
          {!props.browseOnly && entry.provider === 'built-in' && entry.id === 'wheel' && <WheelOptionsPanel onPlaceWheel={props.onPlaceWheel} />}
        </div>
      })}
      {!primitives.length && !entries.length && <p role="status">No shapes or props found.</p>}
    </div>
    {props.onKeepOpenChange && <label className="prop-browser__keep-open"><input type="checkbox" checked={props.keepOpen === true} onChange={(event) => props.onKeepOpenChange?.(event.target.checked)} /> Keep open for quick copies</label>}
    {props.recentlyAddedName && props.onFrameAddedProp && <button type="button" className="prop-browser__frame-added" onClick={props.onFrameAddedProp}>Frame added prop · {props.recentlyAddedName}</button>}
    {props.browseOnly && <div className="prop-browser__browse-actions">
      <button type="button" disabled={!props.selectedBrowseId || Boolean(props.switchBlockedReason)} title={props.switchBlockedReason ?? undefined} onClick={props.onSwitchToBuild}>Switch to Build</button>
      {props.switchBlockedReason && <p role="status">{props.switchBlockedReason}</p>}
    </div>}
  </section>
}
