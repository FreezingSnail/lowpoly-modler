/** Reusable cache for explicitly pinned, scoped Modler inspection reads. */
const cacheKinds = new Set(['keys', 'clips', 'cameras', 'parts', 'groups', 'camera-keys'])

export function createModelingSession({ callTool, maxEntries = 64, generation = 0, client = '', role = '' } = {}) {
  if (typeof callTool !== 'function') throw new TypeError('callTool required')
  let revision = null
  let currentGeneration = generation
  let currentClient = client
  let currentRole = role
  let epoch = 0
  const reads = new Map()
  const refs = new Map()
  const key = (tool, args) => JSON.stringify([currentGeneration, currentClient, currentRole, revision, tool, args])
  const clearReads = () => reads.clear()
  const clear = () => { clearReads(); refs.clear() }
  function reset(next = {}) {
    if (typeof next !== 'object' || next === null) next = { generation: next }
    currentGeneration = next.generation ?? currentGeneration + 1
    currentClient = next.client ?? currentClient
    currentRole = next.role ?? currentRole
    revision = null
    epoch++
    clear()
  }
  async function call(tool, args = {}, options = {}) {
    const pinned = options.pinned === true
    const kind = args?.query?.kind
    const eligible = pinned && revision !== null && tool === 'inspect_scene' && cacheKinds.has(kind)
    const startEpoch = epoch
    const k = eligible ? key(tool, args) : null
    if (k && reads.has(k)) return reads.get(k)
    let result
    try {
      result = tool === 'get_modeling_reference'
        ? await reference(JSON.stringify(args), () => callTool(tool, args))
        : await callTool(tool, args)
    } catch (error) { epoch++; clear(); throw error }
    if (result?.isError) { epoch++; clear(); return result }
    let data = result?.structuredContent
    if (tool === 'inspect_scene' && result?.content?.[0]?.text?.startsWith('# TOON 4.4\n')) {
      try {
        const { inspectionData } = await import('./inspection-result.mjs')
        data = inspectionData(result.content[0].text)
        result = { ...result, structuredContent: data }
      } catch (error) { epoch++; clear(); throw error }
    }
    if (startEpoch !== epoch) return result
    if (tool === 'inspect_scene' && data?.generation !== undefined && data.generation !== currentGeneration) reset({ generation: data.generation })
    const nextRevision = data?.revision ?? result?.revision
    const receiptRevision = /^(?:edit_|apply_|create_|delete_|remove_|paint_|set_|reset|load_|open_project|new_project)/i.test(tool)
      ? data?.compact?.revision
      : undefined
    const authoritativeRevision = receiptRevision ?? nextRevision
    if (authoritativeRevision !== undefined && authoritativeRevision !== revision) { revision = authoritativeRevision; epoch++; clearReads() }
    if (/^(?:edit_|apply_|create_|delete_|remove_|paint_|set_|reset|load_|open_project|new_project)/i.test(tool)) { epoch++; clearReads() }
    if (k && startEpoch === epoch) { reads.set(key(tool, args), result); if (reads.size > maxEntries) reads.delete(reads.keys().next().value) }
    return result
  }
  function reference(id, load) {
    if (!refs.has(id)) {
      const pending = Promise.resolve().then(load).then(result => {
        if (result?.isError) refs.delete(id)
        return result
      }).catch(error => { refs.delete(id); throw error })
      refs.set(id, pending)
      if (refs.size > maxEntries) refs.delete(refs.keys().next().value)
    }
    return refs.get(id)
  }
  return { call, refreshSummary: (args = {}) => call('inspect_scene', { ...args, query: { kind: 'summary' } }), reference,
    get revision() { return revision }, reset }
}
