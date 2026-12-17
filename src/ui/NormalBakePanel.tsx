/**
 * Desktop normal-bake panel (8ya.2): source/receiver picks, cancellable
 * preview through the shared live-API registry, fixed-camera before/
 * after comparison under two light directions, and guarded commit
 * (maps alone, or maps + explicit eligible removals in one undo step).
 *
 * This panel calls `api.bakeSurfaceNormals` / `api.renderScene` — the
 * exact dispatchers behind MCP `bake_surface_normals` / `render_scene` —
 * so a desktop preview and an MCP preview of the same selection produce
 * the same candidate bytes and the same committed normal pages.
 */

import { useEffect, useRef, useState } from 'react'
import type { LiveEditorApi } from '../scripting/liveEditorApi'
import {
  BAKE_LIGHT_DIRECTIONS,
  buildNormalBakeStart,
  describeBakeStatus,
  type BakeLightName,
} from './normalBakePanelModel'

export interface NormalBakePanelProps {
  api: LiveEditorApi
  /** Current committed revision; recorded as the pin at start. */
  revision: number
  parts: ReadonlyArray<{ id: string; name: string }>
  selectedPartIds: readonly string[]
  onStatus: (message: string) => void
}

export default function NormalBakePanel({
  api,
  revision,
  parts,
  selectedPartIds,
  onStatus,
}: NormalBakePanelProps) {
  const [sourceIds, setSourceIds] = useState<string[]>([])
  const [receiverIds, setReceiverIds] = useState<string[]>([])
  const [removeIds, setRemoveIds] = useState<string[]>([])
  const [distance, setDistance] = useState('0.6')
  const [strength, setStrength] = useState('1')
  const [replaceLayer, setReplaceLayer] = useState(false)
  const [rigidRest, setRigidRest] = useState(false)
  const [jobId, setJobId] = useState<string | null>(null)
  const [candidateId, setCandidateId] = useState<string | null>(null)
  const [jobStatus, setJobStatus] = useState<string>('idle')
  const [summaryText, setSummaryText] = useState('')
  const [light, setLight] = useState<BakeLightName>('left')
  const [beforeUrl, setBeforeUrl] = useState<string | null>(null)
  const [afterUrl, setAfterUrl] = useState<string | null>(null)
  const pinRevisionRef = useRef<number | null>(null)
  const pollRef = useRef<number | null>(null)

  const stopPolling = (): void => {
    if (pollRef.current !== null) {
      window.clearInterval(pollRef.current)
      pollRef.current = null
    }
  }

  useEffect(() => stopPolling, [])

  const applyStatus = (status: Record<string, unknown>): void => {
    setJobStatus(typeof status.status === 'string' ? status.status : 'unknown')
    if (typeof status.candidateId === 'string') setCandidateId(status.candidateId)
    const text = describeBakeStatus(status as never)
    setSummaryText(text)
    onStatus(text)
    if (status.status !== 'running') stopPolling()
  }

  const pollOnce = (id: string): void => {
    applyStatus(api.bakeSurfaceNormals({ action: 'status', jobId: id }))
  }

  const handleStart = (): void => {
    stopPolling()
    setCandidateId(null)
    setBeforeUrl(null)
    setAfterUrl(null)
    const parsedDistance = Number(distance)
    const parsedStrength = Number(strength)
    const result = api.bakeSurfaceNormals(buildNormalBakeStart({
      baseRevision: revision,
      sourcePartIds: sourceIds,
      receiverPartIds: receiverIds,
      projectionDistance: parsedDistance,
      normalStrength: Number.isFinite(parsedStrength) ? parsedStrength : undefined,
      replaceExistingNormalLayer: replaceLayer,
      posePolicy: rigidRest ? 'rigid-rest' : undefined,
    }))
    if (result.ok !== true || typeof result.jobId !== 'string') {
      const message = typeof result.message === 'string'
        ? result.message
        : 'Normal bake could not start'
      setJobStatus('failed')
      setSummaryText(message)
      onStatus(`Normal bake failed · ${message} · nothing changed`)
      return
    }
    pinRevisionRef.current = revision
    const id = result.jobId
    setJobId(id)
    setJobStatus('running')
    setSummaryText('Baking normals… (validating)')
    onStatus('Baking normals…')
    pollRef.current = window.setInterval(() => pollOnce(id), 250)
    pollOnce(id)
  }

  const handleCancel = (): void => {
    if (jobId === null) return
    stopPolling()
    const result = api.bakeSurfaceNormals({ action: 'cancel', jobId })
    applyStatus(result)
    setCandidateId(null)
  }

  const handleRenderCompare = async (): Promise<void> => {
    const pin = pinRevisionRef.current
    if (candidateId === null || pin === null) return
    const direction = BAKE_LIGHT_DIRECTIONS[light]
    const base = { baseRevision: pin, width: 512, height: 512, lightDirection: direction }
    const before = await api.renderScene(base)
    if (before.ok) {
      setBeforeUrl(`data:image/png;base64,${before.png}`)
    } else {
      onStatus(`Before render failed · ${before.message}`)
      return
    }
    const after = await api.renderScene({
      ...base,
      bakeCandidateId: candidateId,
      ...(removeIds.length === 0 ? {} : { removePartIds: removeIds }),
    })
    if (after.ok) {
      setAfterUrl(`data:image/png;base64,${after.png}`)
    } else {
      onStatus(`After render failed · ${after.message}`)
    }
  }

  const handleCommit = (withRemovals: boolean): void => {
    const pin = pinRevisionRef.current
    if (candidateId === null || pin === null) return
    const result = api.bakeSurfaceNormals({
      action: 'commit',
      candidateId,
      baseRevision: pin,
      ...(withRemovals && removeIds.length > 0 ? { removePartIds: removeIds } : {}),
    })
    if (result.ok === true) {
      setJobStatus('committed')
      const text = `Baked normals committed · revision ${String(result.revision)} · Cmd/Ctrl+Z to undo`
      setSummaryText(text)
      onStatus(text)
    } else {
      const message = typeof result.message === 'string' ? result.message : 'commit failed'
      const text = `Normal bake commit failed · ${message}`
      setSummaryText(text)
      onStatus(text)
    }
  }

  const toggle = (
    list: string[],
    setList: (next: string[]) => void,
    partId: string,
  ): void => {
    setList(list.includes(partId) ? list.filter((id) => id !== partId) : [...list, partId])
  }

  const nameFor = (partId: string): string =>
    parts.find((part) => part.id === partId)?.name ?? partId

  const listedIds = [...new Set([...selectedPartIds, ...sourceIds, ...receiverIds])]

  return (
    <section className="panel-section" aria-label="Normal bake" data-normal-bake-panel="">
      <div className="panel-hint" data-normal-bake-title="">
        Bake detail into normals
      </div>
      <div role="group" aria-label="Bake selections">
        <button
          type="button"
          data-bake-sources-from-selection=""
          onClick={() => setSourceIds([...selectedPartIds])}
        >
          Sources = selection
        </button>
        <button
          type="button"
          data-bake-receivers-from-selection=""
          onClick={() => setReceiverIds([...selectedPartIds])}
        >
          Receivers = selection
        </button>
      </div>
      <ul aria-label="Bake parts">
        {listedIds.map((partId) => (
          <li key={partId}>
            <label>
              <input
                type="checkbox"
                data-bake-source={partId}
                checked={sourceIds.includes(partId)}
                onChange={() => toggle(sourceIds, setSourceIds, partId)}
              />{' '}
              source {nameFor(partId)}
            </label>
            <label>
              <input
                type="checkbox"
                data-bake-receiver={partId}
                checked={receiverIds.includes(partId)}
                onChange={() => toggle(receiverIds, setReceiverIds, partId)}
              />{' '}
              receiver
            </label>
            <label>
              <input
                type="checkbox"
                data-bake-remove={partId}
                checked={removeIds.includes(partId)}
                onChange={() => toggle(removeIds, setRemoveIds, partId)}
              />{' '}
              remove after bake
            </label>
          </li>
        ))}
      </ul>
      <label>
        Projection distance{' '}
        <input
          data-bake-distance=""
          value={distance}
          onChange={(event) => setDistance(event.target.value)}
          inputMode="decimal"
        />
      </label>
      <label>
        Normal strength{' '}
        <input
          data-bake-strength=""
          value={strength}
          onChange={(event) => setStrength(event.target.value)}
          inputMode="decimal"
        />
      </label>
      <label>
        <input
          type="checkbox"
          data-bake-replace-layer=""
          checked={replaceLayer}
          onChange={(event) => setReplaceLayer(event.target.checked)}
        />{' '}
        Replace existing normal layer
      </label>
      <label>
        <input
          type="checkbox"
          data-bake-rigid-rest=""
          checked={rigidRest}
          onChange={(event) => setRigidRest(event.target.checked)}
        />{' '}
        Allow shared rigid ancestor rest-pose bake (removals disabled)
      </label>
      <div role="group" aria-label="Bake actions">
        <button
          type="button"
          data-bake-start=""
          disabled={sourceIds.length === 0 || receiverIds.length === 0 || jobStatus === 'running'}
          onClick={handleStart}
        >
          Preview bake
        </button>
        {(jobStatus === 'running' || jobStatus === 'ready') && (
          <button type="button" data-bake-cancel="" onClick={handleCancel}>
            Cancel bake
          </button>
        )}
      </div>
      {summaryText !== '' && (
        <div className="panel-hint" data-bake-summary="" aria-live="polite">
          {summaryText}
        </div>
      )}
      {candidateId !== null && jobStatus === 'ready' && (
        <>
          <div role="group" aria-label="Comparison light">
            <button
              type="button"
              data-bake-light-left=""
              aria-pressed={light === 'left'}
              onClick={() => setLight('left')}
            >
              Light left
            </button>
            <button
              type="button"
              data-bake-light-right=""
              aria-pressed={light === 'right'}
              onClick={() => setLight('right')}
            >
              Light right
            </button>
            <button type="button" data-bake-render-compare="" onClick={() => void handleRenderCompare()}>
              Render before/after
            </button>
          </div>
          <div>
            {beforeUrl !== null && <img data-bake-before="" src={beforeUrl} alt="Before bake" />}
            {afterUrl !== null && <img data-bake-after="" src={afterUrl} alt="After bake" />}
          </div>
          <div role="group" aria-label="Bake commit choices">
            <button type="button" data-bake-commit-maps="" onClick={() => handleCommit(false)}>
              Commit maps
            </button>
            <button
              type="button"
              data-bake-commit-removals=""
              disabled={removeIds.length === 0 || rigidRest}
              onClick={() => handleCommit(true)}
            >
              Commit maps + removals
            </button>
          </div>
          <span className="panel-hint" data-bake-removal-note="">
            Only eligible parts can be removed with the maps (one undo restores both); ineligible detail stays and is reported.
          </span>
        </>
      )}
    </section>
  )
}
