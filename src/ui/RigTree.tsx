/**
 * Controlled rig hierarchy tree (lowpoly-modler-vxdf.17).
 *
 * Renders the rows derived from the vxdf.6 rig display model and routes
 * session-only visibility, lock, collection and isolation actions through
 * the pure model reducer. Selection reports both the full selection and the
 * primary target so vxdf.8 can synchronize the viewport and timeline.
 */

import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react'
import type { ProjectDocument } from '../editor/document'
import type { RigDisplayModel } from '../viewport/rigDisplayModel'
import { rigTargetAssociatedGeometry } from './animationTimelineRows'
import {
  buildRigTreeView,
  inspectRigTreeNodes,
  nextRigTreeSelection,
  reduceRigTreeState,
  resolveRigTreeRowKeyEvent,
  rigTreeSelectionFromState,
  RIG_MASK_KINDS,
  type RigMaskKind,
  type RigRowMaskState,
  type RigTreeAction,
  type RigTreeRow,
  type RigTreeSelection,
  type RigTreeState,
} from './rigTreeModel'
import './RigTree.css'

export const RIG_MASK_LABELS: Readonly<Record<RigMaskKind, string>> = {
  controls: 'Controls',
  mesh: 'Mesh',
}

export interface RigTreeProps {
  readonly model: RigDisplayModel
  readonly state: RigTreeState
  readonly document?: ProjectDocument
  /** Controlled active mask; when omitted the tree manages a local tab. */
  readonly activeMask?: RigMaskKind
  readonly initialMask?: RigMaskKind
  readonly onActiveMaskChange?: (mask: RigMaskKind) => void
  readonly onAction?: (action: RigTreeAction) => void
  readonly onSelectionChange?: (selection: RigTreeSelection) => void
  readonly onPrimaryTargetChange?: (nodeId: string | null) => void
  readonly onRowActivate?: (nodeId: string) => void
  /** Clear the shared primary target so keying has no target. */
  readonly onClearPrimaryTarget?: () => void
  /** Accessible block reason for the active target (locked/hidden branch). */
  readonly primaryTargetReason?: string | null
  readonly className?: string
}

function rowMaskFor(
  row: RigTreeRow,
  activeMask: RigMaskKind,
): { readonly mask: RigMaskKind; readonly state: RigRowMaskState } {
  const active = row.masks[activeMask]
  if (active.present) return { mask: activeMask, state: active }
  return { mask: row.maskKind, state: row.masks[row.maskKind] }
}

export default function RigTree({
  model,
  state,
  document,
  activeMask,
  initialMask = 'controls',
  onActiveMaskChange,
  onAction,
  onSelectionChange,
  onPrimaryTargetChange,
  onRowActivate,
  onClearPrimaryTarget,
  primaryTargetReason = null,
  className,
}: RigTreeProps) {
  const [localMask, setLocalMask] = useState<RigMaskKind>(initialMask)
  const [focusRequestKey, setFocusRequestKey] = useState<string | null>(null)
  const [collectionName, setCollectionName] = useState('')
  const rowRefs = useRef(new Map<string, HTMLDivElement>())

  const mask = activeMask ?? localMask
  const view = useMemo(
    () => buildRigTreeView(model, state, { document }),
    [model, state, document],
  )
  const diagnosticCatalog = useMemo(
    () => view.diagnostics.length ? inspectRigTreeNodes(model, { document }) : null,
    [model, document, view.diagnostics.length],
  )
  const describe = (issue: typeof view.diagnostics[number]) => {
    const key = diagnosticCatalog?.keysById.get(issue.nodeId ?? '')
    const path = diagnosticCatalog?.entriesByKey.get(key ?? '')?.pathNames.join(' › ')
    const explanation = {
      'coincident-pivots': 'Shares the parent pivot. No line is drawn between them.',
      'missing-parent': 'The parent joint is missing.',
      'parent-cycle': 'A joint is its own ancestor.',
      'ambiguous-node-id': 'Several nodes share an identifier.',
      'missing-animation-target': 'An animation target is missing.',
      'missing-shared-rig-control': 'A shared control is missing.',
      'shared-rig-parent-changed': 'The shared control has a different parent.',
      'shared-rig-rest-changed': 'The shared rest pose changed.',
      'zero-length-end-guide': 'The bone end guide has zero length.',
      'skeletal-disconnected': 'The skeletal joint is disconnected from its parent.',
    }[issue.kind]
    return [path || issue.bindingName, explanation].filter(Boolean).join(' — ')
  }
  const rowsByKey = useMemo(() => {
    const map = new Map<string, RigTreeRow>()
    for (const row of view.rows) map.set(row.key, row)
    return map
  }, [view.rows])

  const primaryRow = view.primaryTargetRow
  const selectedRowForTarget = useMemo(
    () => view.rows.find((row) => row.id === view.primaryTargetId) ?? null,
    [view.rows, view.primaryTargetId],
  )
  const targetRow = primaryRow ?? selectedRowForTarget
  const associatedGeometry = useMemo(
    () =>
      document === undefined
        ? []
        : rigTargetAssociatedGeometry(model, document, view.primaryTargetId),
    [document, model, view.primaryTargetId],
  )
  const targetRowPath =
    targetRow === null ? null : targetRow.pathNames.join(' > ')
  const targetLocked =
    targetRow !== null &&
    (targetRow.masks.controls.locked ||
      targetRow.masks.mesh.locked ||
      targetRow.locked)
  const targetHidden = view.primaryTargetHidden || targetRow?.hidden === true

  // Reveal a selection made in another surface (viewport pick, timeline row,
  // clear) by scrolling its row into view without changing search or drafts.
  const primaryRowKey = targetRow?.key ?? null
  useEffect(() => {
    if (primaryRowKey === null) return
    const element = rowRefs.current.get(primaryRowKey)
    element?.scrollIntoView?.({ block: 'nearest' })
  }, [primaryRowKey])

  const maskState = state.masks[mask]
  const collections = view.collections[mask]
  const focusKey =
    focusRequestKey !== null && rowsByKey.has(focusRequestKey)
      ? focusRequestKey
      : (view.primaryTargetRow?.key ??
        view.rows.find((row) => row.selected)?.key ??
        view.rows[0]?.key ??
        null)

  const selectMask = (nextMask: RigMaskKind) => {
    if (nextMask === mask) return
    if (activeMask === undefined) setLocalMask(nextMask)
    onActiveMaskChange?.(nextMask)
  }

  const focusRow = (key: string) => {
    setFocusRequestKey(key)
    rowRefs.current.get(key)?.focus()
  }

  const applySelection = (
    row: RigTreeRow,
    options: { additive?: boolean; range?: boolean } = {},
  ) => {
    const next = nextRigTreeSelection(state, view.rows, row.key, options)
    setFocusRequestKey(row.key)
    onPrimaryTargetChange?.(next.selection.primaryTargetId)
    onSelectionChange?.(next.selection)
    onRowActivate?.(row.id)
    onAction?.({
      type: 'set-selection',
      selectedIds: next.selection.selectedIds,
      primaryTargetId: next.selection.primaryTargetId,
      anchorId: next.anchorId,
    })
  }

  const handleRowKeyDown = (
    event: ReactKeyboardEvent<HTMLDivElement>,
    row: RigTreeRow,
  ) => {
    const action = resolveRigTreeRowKeyEvent(view.rows, row.key, event)
    if (action.type === 'none') return
    switch (action.type) {
      case 'move':
        focusRow(action.key)
        return
      case 'expand':
        onAction?.({ type: 'expand-node', nodeId: action.nodeId })
        return
      case 'collapse':
        onAction?.({ type: 'collapse-node', nodeId: action.nodeId })
        return
      case 'select':
        applySelection(row)
        return
    }
  }

  const handleRowClick = (
    event: ReactMouseEvent<HTMLDivElement>,
    row: RigTreeRow,
  ) => {
    applySelection(row, {
      additive: event.metaKey || event.ctrlKey,
      range: event.shiftKey,
    })
  }

  return (
    <section
      className={`rig-tree${className === undefined ? '' : ` ${className}`}`}
      aria-label="Rig hierarchy"
      data-rig-tree=""
      data-rig-mask={mask}
      data-rig-primary-target={view.primaryTargetId ?? ''}
      data-rig-hidden-selection={
        view.primaryTargetHidden || view.hiddenSelectionIds.length > 0
          ? 'true'
          : 'false'
      }
    >
      <header className="rig-tree__header">
        <h3 className="rig-tree__title">Rig hierarchy</h3>
        <div
          className="rig-tree__masks"
          role="group"
          aria-label="Visibility mask"
        >
          {RIG_MASK_KINDS.map((kind) => (
            <button
              key={kind}
              type="button"
              className="rig-tree__mask-tab"
              data-rig-mask-tab={kind}
              aria-pressed={mask === kind}
              onClick={() => selectMask(kind)}
            >
              {RIG_MASK_LABELS[kind]}
            </button>
          ))}
        </div>
      </header>

      <label className="rig-tree__search">
        <span>Search</span>
        <input
          type="search"
          aria-label="Search rig hierarchy"
          data-rig-search=""
          value={state.searchTerm}
          placeholder="Filter nodes"
          onChange={(event) =>
            onAction?.({ type: 'set-search', term: event.target.value })
          }
        />
      </label>

      <div
        className="rig-tree__status"
        role="status"
        aria-live="polite"
        data-rig-status=""
        data-rig-primary-target-id={view.primaryTargetId ?? ''}
        data-rig-primary-target-hidden={targetHidden ? 'true' : 'false'}
        data-rig-primary-target-locked={targetLocked ? 'true' : 'false'}
        data-rig-primary-target-path={targetRowPath ?? ''}
      >
        <span data-rig-primary-target-readout="">
          {view.primaryTargetId === null
            ? 'No primary target'
            : `Primary target: ${
                view.primaryTargetRow?.name ?? view.primaryTargetId
              }`}
        </span>
        {targetRowPath !== null && (
          <span data-rig-primary-target-path-readout="">
            {' '}· {targetRowPath}
          </span>
        )}
        {associatedGeometry.length > 0 && (
          <span
            data-rig-associated-geometry={associatedGeometry
              .map((geometry) => geometry.id)
              .join(',')}
            data-rig-associated-geometry-readout=""
          >
            {' '}· Geometry: {associatedGeometry
              .map((geometry) => geometry.name)
              .join(', ')}
          </span>
        )}
        {targetHidden && (
          <span data-rig-hidden-selection-note=""> (hidden selection)</span>
        )}
        {targetLocked && (
          <span data-rig-locked-selection-note="">
            {' '}· Locked branch · unlock it before dragging or keying.
          </span>
        )}
        {primaryTargetReason !== null && primaryTargetReason.trim() !== '' && (
          <span data-rig-target-reason="" role="note">
            {' '}· {primaryTargetReason}
          </span>
        )}
        {onClearPrimaryTarget !== undefined && (
          <button
            type="button"
            data-rig-clear-primary-target=""
            aria-label="Clear primary target"
            title="Clear the active target so keying has no target"
            disabled={
              view.primaryTargetId === null &&
              view.missingSelectionIds.length === 0
            }
            onClick={() => onClearPrimaryTarget()}
          >
            Clear target
          </button>
        )}
      </div>

      {maskState.isolationNodeIds.length > 0 && (
        <div className="rig-tree__isolation" data-rig-isolation="">
          <span>
            Isolated branch: {maskState.isolationNodeIds.at(-1) ?? ''}
          </span>
          <button
            type="button"
            data-rig-restore-isolation=""
            aria-label="Restore isolation"
            onClick={() => onAction?.({ type: 'restore-isolation', mask })}
          >
            Restore isolation
          </button>
        </div>
      )}

      <div className="rig-tree__collections" data-rig-collections-section="">
        <h4>Session collections</h4>
        {collections.length > 0 && (
          <ul
            className="rig-tree__collection-list"
            aria-label={`Session collections (${RIG_MASK_LABELS[mask]})`}
            data-rig-collections=""
          >
            {collections.map((collection) => (
              <li
                key={collection.id}
                data-rig-collection-id={collection.id}
                data-rig-collection-enabled={
                  collection.enabled ? 'true' : 'false'
                }
              >
                <input
                  type="checkbox"
                  checked={collection.enabled}
                  aria-label={`Enable collection ${collection.name}`}
                  data-rig-collection-enabled=""
                  onChange={(event) =>
                    onAction?.({
                      type: 'set-collection-enabled',
                      mask,
                      collectionId: collection.id,
                      enabled: event.target.checked,
                    })
                  }
                />
                <span data-rig-collection-name="">{collection.name}</span>
                <button
                  type="button"
                  aria-label={`Add selected to ${collection.name}`}
                  data-rig-collection-add=""
                  disabled={state.selectedIds.length === 0}
                  onClick={() =>
                    onAction?.({
                      type: 'add-to-collection',
                      mask,
                      collectionId: collection.id,
                      nodeIds: state.selectedIds,
                    })
                  }
                >
                  Add selected
                </button>
                <button
                  type="button"
                  aria-label={`Delete collection ${collection.name}`}
                  data-rig-collection-delete=""
                  onClick={() =>
                    onAction?.({
                      type: 'delete-collection',
                      mask,
                      collectionId: collection.id,
                    })
                  }
                >
                  Delete
                </button>
              </li>
            ))}
          </ul>
        )}
        <div className="rig-tree__collection-create">
          <input
            aria-label="Collection name"
            data-rig-collection-name-input=""
            value={collectionName}
            placeholder="Collection name"
            onChange={(event) => setCollectionName(event.target.value)}
          />
          <button
            type="button"
            data-rig-collection-create=""
            aria-label="Create collection"
            onClick={() => {
              onAction?.({
                type: 'create-collection',
                mask,
                name: collectionName,
                nodeIds: state.selectedIds,
              })
              setCollectionName('')
            }}
          >
            New collection
          </button>
        </div>
      </div>

      {view.diagnostics.length > 0 && (
        <details open={view.diagnostics.some(issue => issue.severity === 'error') || undefined}>
          <summary>Rig notes ({view.diagnostics.length})</summary>
        <ul
          className="rig-tree__diagnostics"
          aria-label="Rig diagnostics"
          data-rig-diagnostics=""
        >
          {view.diagnostics.map((diagnostic, index) => (
            <li
              key={`${diagnostic.kind}-${diagnostic.nodeId ?? ''}-${diagnostic.bindingName ?? ''}-${diagnostic.clipId ?? ''}-${index}`}
              data-rig-diagnostic-kind={diagnostic.kind}
              data-rig-diagnostic-severity={diagnostic.severity}
            >
              {describe(diagnostic)}
              <details><summary>Details</summary>{diagnostic.message}</details>
            </li>
          ))}
        </ul>
        </details>
      )}

      <div
        className="rig-tree__rows"
        role="tree"
        aria-label="Rig hierarchy"
        aria-multiselectable="true"
        data-rig-tree-rows=""
      >
        {view.rows.length === 0 ? (
          <p className="rig-tree__empty" role="status" data-rig-empty="">
            {view.filter.active
              ? 'No rig nodes match the current search.'
              : 'No rig nodes available.'}
          </p>
        ) : (
          view.rows.map((row) => {
            const rowMask = rowMaskFor(row, mask)
            const hideLabel = rowMask.state.selfHidden
              ? `Show ${row.label}`
              : `Hide ${row.label}`
            const lockLabel = rowMask.state.selfLocked
              ? `Unlock ${row.label}`
              : `Lock ${row.label}`
            const expandedLabel = row.expanded
              ? `Collapse ${row.label}`
              : `Expand ${row.label}`
            const diagnosticText = row.diagnostics
              .map(describe)
              .join(' ')
            return (
              <div
                key={row.key}
                ref={(element) => {
                  if (element === null) rowRefs.current.delete(row.key)
                  else rowRefs.current.set(row.key, element)
                }}
                role="treeitem"
                className={`rig-tree__row rig-tree__row--${row.kind}${
                  row.selected ? ' rig-tree__row--selected' : ''
                }${rowMask.state.hidden ? ' rig-tree__row--hidden' : ''}${
                  rowMask.state.locked ? ' rig-tree__row--locked' : ''
                }`}
                aria-level={row.depth + 1}
                aria-selected={row.selected}
                aria-expanded={row.hasChildren ? row.expanded : undefined}
                aria-label={row.label}
                aria-current={row.primary ? 'true' : undefined}
                tabIndex={row.key === focusKey ? 0 : -1}
                data-rig-row=""
                data-rig-row-key={row.key}
                data-rig-row-id={row.id}
                data-rig-row-kind={row.kind}
                data-rig-row-mask={rowMask.mask}
                data-rig-depth={row.depth}
                data-rig-selected={row.selected ? 'true' : 'false'}
                data-rig-primary={row.primary ? 'true' : 'false'}
                data-rig-visible={rowMask.state.visible ? 'true' : 'false'}
                data-rig-hidden={rowMask.state.hidden ? 'true' : 'false'}
                data-rig-explicit-hidden={
                  rowMask.state.hideSetHidden ? 'true' : 'false'
                }
                data-rig-locked={rowMask.state.locked ? 'true' : 'false'}
                data-rig-isolated={rowMask.state.isolated ? 'true' : 'false'}
                data-rig-isolation-root={
                  rowMask.state.isolationRoot ? 'true' : 'false'
                }
                data-rig-matches-search={row.matched ? 'true' : 'false'}
                data-rig-has-diagnostics={row.hasDiagnostics ? 'true' : 'false'}
                data-rig-skeletal-joint={row.isSkeletalJoint ? 'true' : undefined}
                data-rig-end-guide={row.endGuideId ?? undefined}
                data-rig-binding={row.bindingName ?? undefined}
                title={`${row.kind === 'joint' ? 'Joint' : 'Mesh'}: ${
                  row.pathNames.join(' > ')
                } (${row.id})${
                  row.bindingName === null ? '' : ` · ${row.bindingName}`
                }`}
                style={{ paddingLeft: `${8 + row.depth * 16}px` }}
                onClick={(event) => handleRowClick(event, row)}
                onKeyDown={(event) => handleRowKeyDown(event, row)}
              >
                {row.hasChildren ? (
                  <button
                    type="button"
                    className="rig-tree__disclosure"
                    data-rig-disclosure=""
                    aria-label={expandedLabel}
                    aria-expanded={row.expanded}
                    onClick={(event) => {
                      event.stopPropagation()
                      onAction?.({
                        type: 'toggle-collapsed',
                        nodeId: row.id,
                      })
                    }}
                  >
                    <span aria-hidden="true">{row.expanded ? '▾' : '▸'}</span>
                  </button>
                ) : (
                  <span
                    className="rig-tree__disclosure rig-tree__disclosure--leaf"
                    aria-hidden="true"
                  />
                )}
                <span className="rig-tree__name" data-rig-row-name="">
                  {row.name}
                </span>
                <span className="rig-tree__meta" aria-hidden="true">
                  {row.kind === 'geometry' ? 'mesh' : (row.jointKind ?? 'joint')}
                  {row.bindingName === null ? '' : ` · ${row.bindingName}`}
                  {row.isSkeletalJoint ? ' · bone' : ''}
                  {row.endGuideId ? ' · end guide' : ''}
                  {row.matched ? ' · match' : ''}
                </span>
                {row.hasDiagnostics && (
                  <span
                    className="rig-tree__warning"
                    data-rig-row-diagnostics=""
                    aria-label={`${row.label} has diagnostics`}
                    title={diagnosticText}
                  >
                    !
                  </span>
                )}
                <span className="rig-tree__row-actions">
                  <button
                    type="button"
                    className="rig-tree__action"
                    data-rig-hide-toggle=""
                    aria-label={hideLabel}
                    aria-pressed={rowMask.state.selfHidden}
                    title={
                      row.hasChildren
                        ? 'Hide or show this branch'
                        : 'Hide or show this node'
                    }
                    onClick={(event) => {
                      event.stopPropagation()
                      onAction?.({
                        type: 'toggle-branch-hide',
                        mask: rowMask.mask,
                        nodeId: row.id,
                      })
                    }}
                  >
                    {rowMask.state.selfHidden ? 'Hidden' : 'Visible'}
                  </button>
                  <button
                    type="button"
                    className="rig-tree__action"
                    data-rig-lock-toggle=""
                    aria-label={lockLabel}
                    aria-pressed={rowMask.state.selfLocked}
                    onClick={(event) => {
                      event.stopPropagation()
                      onAction?.({
                        type: 'toggle-lock',
                        mask: rowMask.mask,
                        nodeId: row.id,
                      })
                    }}
                  >
                    {rowMask.state.locked ? 'Locked' : 'Unlocked'}
                  </button>
                  <button
                    type="button"
                    className="rig-tree__action"
                    data-rig-isolate=""
                    aria-label={`Isolate ${row.label}`}
                    aria-pressed={rowMask.state.isolationRoot}
                    onClick={(event) => {
                      event.stopPropagation()
                      onAction?.({
                        type: 'isolate',
                        mask: rowMask.mask,
                        nodeId: row.id,
                      })
                    }}
                  >
                    Isolate
                  </button>
                  {rowMask.state.collectionIds.length > 0 && (
                    <span
                      className="rig-tree__collection-badge"
                      aria-label={`${row.label} is in ${
                        rowMask.state.collectionIds.length
                      } collection${
                        rowMask.state.collectionIds.length === 1 ? '' : 's'
                      }`}
                      data-rig-row-collections=""
                    >
                      {rowMask.state.collectionIds.length}
                    </span>
                  )}
                </span>
              </div>
            )
          })
        )}
      </div>
    </section>
  )
}

/** Convenience controlled helper: reducer dispatch without owning state. */
export function rigTreeActionHandler(
  setState: (next: RigTreeState) => void,
  getState: () => RigTreeState,
): (action: RigTreeAction) => void {
  return (action) => {
    const next = reduceRigTreeState(getState(), action)
    if (next !== getState()) setState(next)
  }
}

/** Selection-only adapter for callers that keep selection outside the state. */
export function rigTreeSelectionAdapter(
  state: RigTreeState,
  onSelectionChange: (selection: RigTreeSelection) => void,
): void {
  onSelectionChange(rigTreeSelectionFromState(state))
}
