import * as THREE from 'three'
import { OrbitControls } from 'three/addons/controls/OrbitControls.js'

const DATA = __ARCH_DATA__
const STACK_GAP = 4.8
const RADIAL_RING_BASE = 7.5
const RADIAL_RING_STEP = 3.6
const RADIAL_Y_GAP = 3.0
const EDGE_SEGMENTS = 20
const reducedMotion =
  typeof window.matchMedia === 'function' &&
  window.matchMedia('(prefers-reduced-motion: reduce)').matches

const stage = document.getElementById('arch-stage')

const info = document.getElementById('arch-info')
const board = document.getElementById('layer-map')
const sceneView = document.getElementById('scene-view')
const search = document.getElementById('arch-search')
const filters = document.querySelector('.filters')
const language = document.getElementById('language')
const viewButtons = document.querySelectorAll('[data-view]')
const byId = new Map(DATA.components.map(node => [node.id, node]))
const layerInputs = []
const rows = []
const buttons = new Map()
const searchText = new Map()
let view = 'layers'
let selectedId = null
let matches = []
let scene = null
let returnTarget = null

const fmt = value => Number(value).toLocaleString('en-US')
const escapeHtml = value => String(value)
  .replaceAll('&', '&amp;')
  .replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;')
  .replaceAll('"', '&quot;')

const shortName = { TypeScript: 'TS', JavaScript: 'JS' }

function languageLabel(node) {
  if (node.external) return 'External'
  return Object.keys(node.languages).map(name => shortName[name] ?? name).join(' + ')
}

function matchesLanguage(node) {
  return !language.value || (language.value === 'External' ? node.external : language.value in node.languages)
}

function buildLayers() {
  const languages = new Set(DATA.components.flatMap(node => Object.keys(node.languages)))
  for (const name of [...languages].sort().concat('External')) {
    const count = DATA.components.filter(node => name === 'External' ? node.external : name in node.languages).length
    language.add(new Option(`${name} (${count})`, name))
  }
  const largest = Math.max(...DATA.components.map(node => node.loc))
  for (const [index, layer] of DATA.layers.entries()) {
    const label = document.createElement('label')
    label.innerHTML = `<input type="checkbox" checked><span style="background:${layer.color}">${layer.short}</span>${escapeHtml(layer.name)}`
    const input = label.querySelector('input')
    input.addEventListener('change', updateMap)
    layerInputs.push(input)
    document.getElementById('arch-layer-toggles').append(label)

    const members = DATA.components.filter(node => node.layer === index)
    const total = members.reduce((sum, node) => sum + node.loc, 0)
    const row = document.createElement('section')
    row.className = 'layer-row'
    row.style.setProperty('--layer', layer.color)
    row.innerHTML = `<header title="${escapeHtml(layer.summary)}">
      <span class="layer-no">${layer.short}</span>
      <h2>${escapeHtml(layer.name)}</h2>
      <span class="layer-total">Layer total: ${fmt(total)} LOC</span>
    </header>`
    const grid = document.createElement('div')
    grid.className = 'components'
    for (const node of members) {
      const button = document.createElement('button')
      button.type = 'button'
      button.dataset.focus = node.id
      button.title = node.desc
      const label = languageLabel(node)
      button.dataset.language = label
      button.style.setProperty('--size', `${100 * node.loc / largest}%`)
      button.innerHTML = `<strong>${escapeHtml(node.label)}</strong>
        <span class="component-meta"><b>${label}</b>${node.external ? '' : `<span>${fmt(node.loc)} LOC</span>`}</span>`
      grid.append(button)
      buttons.set(node.id, button)
      searchText.set(node.id, [node.label, node.id, layer.name, layer.short, node.desc,
        ...node.keyFiles, ...node.files].join(' ').toLowerCase())
    }
    row.append(grid)
    board.append(row)
    rows.push(row)
  }
}

function relationList(edges, endpoint) {
  return edges.map(edge => {
    const other = byId.get(edge[endpoint])
    return `<button type="button" class="neighbor" data-focus="${escapeHtml(other.id)}">
      <span class="edge-swatch edge-${edge.kind}"></span>
      <span class="neighbor-name">${escapeHtml(other.label)} <small>${languageLabel(other)}</small></span>
      <span class="neighbor-kind">${edge.kind}</span>
    </button>`
  }).join('')
}

function renderInfo() {
  info.scrollTop = 0
  const node = byId.get(selectedId)
  if (!node) {
    const hubs = [
      ['document', 'What does a project contain?'],
      ['session', 'How do edits and undo work?'],
      ['app', 'Where does the editor fit together?'],
      ['live-api', 'How do agents edit a scene?'],
      ['mcp-sidecar', 'How do MCP clients connect?'],
    ]
    const suggested = hubs.filter(([id]) => matches.some(node => node.id === id))
    const choices = suggested.length ? suggested : matches.slice(0, 5).map(node => [node.id, 'Explore this component'])
    if (!matches.length) {
      info.innerHTML = `<h2>No matching components</h2><p>Adjust the filters or search to explore the map.</p>`
      return
    }
    info.innerHTML = `<h2>Where to start</h2>
      <p>Choose a component to see what it does, where it lives and how it connects.</p>
      <div class="hub-list">${choices.map(([id, question]) => {
        const hub = byId.get(id)
        return `<button type="button" data-focus="${id}">
          <span class="hub-dot" style="background:${DATA.layers[hub.layer].color}"></span>
          <span><strong>${escapeHtml(hub.label)} · ${escapeHtml(languageLabel(hub))}</strong>${question}</span>
        </button>`
      }).join('')}</div>`
    return
  }

  const layer = DATA.layers[node.layer]
  const outgoing = DATA.edges.filter(edge => edge.from === selectedId)
  const incoming = DATA.edges.filter(edge => edge.to === selectedId)
  const size = node.external ? 'External process boundary'
    : `${fmt(node.loc)} LOC · ${fmt(node.fileCount)} file${node.fileCount === 1 ? '' : 's'}`
  const breakdown = Object.entries(node.languages).map(([name, group]) =>
    `<div><dt>${name}</dt><dd>${fmt(group.loc)} LOC · ${group.files} file${group.files === 1 ? '' : 's'}</dd></div>`
  ).join('')
  info.innerHTML = `<div class="info-actions">
      <span class="info-layer" style="border-color:${layer.color}">${layer.short} · ${escapeHtml(layer.name)}</span>
      <button type="button" data-focus="">Clear</button>
    </div>
    <h2>${escapeHtml(node.label)}</h2>
    ${Object.keys(node.languages).length === 1 ? '' : `<p class="info-meta">${size}</p>`}
    ${breakdown ? `<dl class="breakdown">${breakdown}</dl>` : ''}
    <p>${escapeHtml(node.desc)}</p>
    <h3>Key files</h3>
    <ul class="file-list">${node.keyFiles.map(file => `<li><code>${escapeHtml(file)}</code></li>`).join('')}</ul>
    ${outgoing.length ? `<h3>Depends on / flows to (${outgoing.length})</h3>${relationList(outgoing, 'to')}` : ''}
    ${incoming.length ? `<h3>Used by / receives from (${incoming.length})</h3>${relationList(incoming, 'from')}` : ''}`
}

function updateMap() {
  const query = search.value.trim().toLowerCase()
  const visible = layerInputs.map(input => input.checked)
  const layers = new Set()
  matches = DATA.components.filter(node => visible[node.layer] && matchesLanguage(node) && searchText.get(node.id).includes(query))
  const ids = new Set(matches.map(node => node.id))
  if (selectedId && !ids.has(selectedId)) selectedId = null
  renderInfo()
  const neighbors = new Set()
  for (const edge of DATA.edges) {
    if (edge.from === selectedId) neighbors.add(edge.to)
    if (edge.to === selectedId) neighbors.add(edge.from)
  }
  for (const node of DATA.components) {
    const button = buttons.get(node.id)
    button.hidden = !ids.has(node.id)
    if (!button.hidden) layers.add(node.layer)
    button.setAttribute('aria-pressed', String(node.id === selectedId))
    button.classList.toggle('related', neighbors.has(node.id))
  }
  rows.forEach((row, index) => { row.hidden = !layers.has(index) })
  board.classList.toggle('has-selection', !!selectedId)
  document.getElementById('layer-count').textContent = `${visible.filter(Boolean).length}/${visible.length}`
  document.getElementById('result-count').textContent = `${matches.length} of ${DATA.components.length} components${language.value ? ` · ${language.value}` : ''}`
  document.getElementById('empty-map').hidden = matches.length > 0
  document.getElementById('map-key').textContent = view !== 'layers'
    ? 'Press Enter in search to focus the first match.'
    : selectedId
      ? 'Outlined components connect directly to the selection. The inspector lists all connections, including hidden layers.'
      : 'TS = TypeScript · JS = JavaScript · Bars compare non-test lines of code (LOC). Layer totals include all components.'
  board.hidden = view !== 'layers'
  sceneView.hidden = view === 'layers' || !matches.length
  scene?.update(view, ids, layers, neighbors)
}

function selectNode(id, trigger) {
  const fromInfo = info.contains(trigger)
  if (id) {
    if (!matchesLanguage(byId.get(id))) language.value = ''
    layerInputs[byId.get(id).layer].checked = true
    if (!searchText.get(id).includes(search.value.trim().toLowerCase())) search.value = ''
    if (!fromInfo) returnTarget = trigger
    else if (!selectedId) returnTarget = buttons.get(id)
  }
  selectedId = id
  updateMap()
  if (id) {
    info.focus({ preventScroll: true })
    if (window.matchMedia('(max-width: 900px)').matches) info.scrollIntoView({ block: 'start' })
  } else if (fromInfo || !trigger) {
    const target = returnTarget?.getClientRects().length ? returnTarget : search
    target.focus()
  }
}

function setView(mode) {
  view = mode
  for (const button of viewButtons) button.setAttribute('aria-pressed', String(button.dataset.view === mode))
  updateMap()
  if (mode !== 'layers' && !scene) {
    scene = createScene()
    if (scene) updateMap()
  }
}

function showFallback() {
  document.getElementById('arch-fallback').hidden = false
  for (const button of viewButtons) button.disabled = button.dataset.view !== 'layers'
  setView('layers')
}

buildLayers()
updateMap()
document.querySelector('.text-map').open = false
document.querySelector('.arch-figure').hidden = false
for (const button of viewButtons) button.addEventListener('click', () => setView(button.dataset.view))
document.querySelector('.arch-figure').addEventListener('click', event => {
  const button = event.target.closest('[data-focus]')
  if (button) selectNode(button.dataset.focus || null, button)
})
document.addEventListener('click', event => {
  if (!filters.contains(event.target)) filters.open = false
})
function showAllLayers() {
  for (const input of layerInputs) input.checked = true
  updateMap()
}
document.getElementById('show-all').addEventListener('click', showAllLayers)
document.getElementById('reset-filters').addEventListener('click', () => {
  search.value = ''
  language.value = ''
  showAllLayers()
  search.focus()
})
language.addEventListener('change', updateMap)
search.addEventListener('input', updateMap)
search.addEventListener('keydown', event => {
  if (event.key === 'Enter' && matches.length) {
    const query = search.value.trim().toLowerCase()
    const match = matches.find(node => node.label.toLowerCase().startsWith(query)) ?? matches[0]
    selectNode(match.id, search)
    if (view !== 'layers') scene.focusNode(match.id)
  }
})
document.addEventListener('keydown', event => {
  if (event.key !== 'Escape') return
  event.preventDefault()
  if (filters.open) {
    filters.open = false
    filters.querySelector('summary').focus()
  } else if (event.target === search && search.value) {
    search.value = ''
    updateMap()
  } else if (selectedId) {
    selectNode(null)
  }
})

function createScene() {
  const tooltip = document.getElementById('arch-tooltip')
  const rotateButton = document.getElementById('arch-rotate')
  const resetButton = document.getElementById('arch-reset')
  const nodes = new Map()
  const nodeList = []

  let renderer
  try {
    renderer = new THREE.WebGLRenderer({
      antialias: true,
      alpha: false,
      powerPreference: 'high-performance',
    })
  } catch {
    showFallback()
    return null
  }

  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2))
  renderer.domElement.tabIndex = -1
  renderer.domElement.setAttribute('role', 'img')
  renderer.domElement.setAttribute(
    'aria-label',
    'Interactive 3D map of Lowpoly Modler layers and components. Use Layers for keyboard navigation.',
  )
  stage.appendChild(renderer.domElement)
  renderer.domElement.addEventListener('webglcontextlost', (event) => {
    event.preventDefault()
    showFallback()
  })

  const scene = new THREE.Scene()
  scene.background = new THREE.Color('#101724')
  scene.fog = new THREE.Fog('#101724', 92, 250)

  const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 500)
  camera.position.set(34, 28, 48)

  const controls = new OrbitControls(camera, renderer.domElement)
  controls.enableDamping = true
  controls.dampingFactor = 0.075
  controls.rotateSpeed = 0.68
  controls.zoomSpeed = 0.85
  controls.panSpeed = 0.8
  controls.minDistance = 16
  controls.maxDistance = 270
  controls.maxPolarAngle = Math.PI * 0.49
  controls.autoRotateSpeed = 0.7

  scene.add(new THREE.AmbientLight(0xf3ead2, 0.78))
  const hemi = new THREE.HemisphereLight(0xd9e8ff, 0x2b2438, 0.62)
  scene.add(hemi)
  const keyLight = new THREE.DirectionalLight(0xfff6e6, 1.65)
  keyLight.position.set(26, 58, 32)
  scene.add(keyLight)
  const rimLight = new THREE.DirectionalLight(0x7fa7ef, 0.55)
  rimLight.position.set(-36, 24, -34)
  scene.add(rimLight)

  const grid = new THREE.GridHelper(96, 24, 0x2b3a52, 0x1b2638)
  grid.position.y = -1.15
  grid.material.transparent = true
  grid.material.opacity = 0.38
  grid.material.depthWrite = false
  scene.add(grid)

  const slabGroup = new THREE.Group()
  const ringGroup = new THREE.Group()
  const nodeGroup = new THREE.Group()
  const edgeGroup = new THREE.Group()
  const particleGroup = new THREE.Group()
  scene.add(slabGroup, ringGroup, nodeGroup, edgeGroup, particleGroup)

  // --------------------------------------------------------------- metrics
  function boxMetrics(component) {
    const size = component.external ? 0.96 : 0.85 + Math.sqrt(Math.max(component.loc, 60)) / 85
    return {
      size,
      w: size * 1.65,
      h: 0.48 + size * 0.28,
      d: size * 1.65,
    }
  }

  // --------------------------------------------------------------- layouts
  const stackPositions = new Map()
  const radialPositions = new Map()
  const slabSpecs = []
  const ringSpecs = []

  for (const [layerIndex, layer] of DATA.layers.entries()) {
    const members = DATA.components.filter((component) => component.layer === layerIndex)
    if (members.length === 0) continue
    const metrics = members.map((component) => boxMetrics(component))
    const maxW = Math.max(...metrics.map((m) => m.w))
    const maxH = Math.max(...metrics.map((m) => m.h))
    const cols = members.length <= 3 ? members.length : 4
    const rows = Math.ceil(members.length / cols)
    const spacingX = maxW + 1.95
    const spacingZ = maxW + 2.05
    const baseY = layerIndex * STACK_GAP

    members.forEach((component, index) => {
      const col = index % cols
      const row = Math.floor(index / cols)
      const m = metrics[index]
      stackPositions.set(
        component.id,
        new THREE.Vector3(
          (col - (cols - 1) / 2) * spacingX,
          baseY + m.h / 2,
          (row - (rows - 1) / 2) * spacingZ,
        ),
      )
    })

    const halfW = ((cols - 1) / 2) * spacingX + maxW / 2 + 1.55
    const halfD = ((rows - 1) / 2) * spacingZ + maxW / 2 + 1.45
    slabSpecs.push({
      layerIndex,
      layer,
      halfW,
      halfD,
      y: baseY - 0.58,
      maxW,
    })

    const ringRadius = RADIAL_RING_BASE + layerIndex * RADIAL_RING_STEP
    const radialBaseY = layerIndex * RADIAL_Y_GAP
    const angleOffset = -Math.PI / 2 + layerIndex * 0.33
    members.forEach((component, index) => {
      const m = metrics[index]
      const angle = angleOffset + (index / members.length) * Math.PI * 2
      radialPositions.set(
        component.id,
        new THREE.Vector3(
          Math.cos(angle) * ringRadius,
          radialBaseY + m.h / 2,
          Math.sin(angle) * ringRadius,
        ),
      )
    })
    ringSpecs.push({ layerIndex, layer, radius: ringRadius, y: radialBaseY - 0.25, maxH })
  }

  // --------------------------------------------------------------- labels
  // Use screen-space labels so text stays legible at any zoom level.
  const labels = []
  function makeLabel(text, color, position, id = null) {
    const element = document.createElement('span')
    element.className = id ? 'scene-label' : 'scene-label layer-tag'
    element.style.setProperty('--layer', color)
    element.textContent = text
    stage.append(element)
    labels.push({ element, position, id })
  }

  const point = new THREE.Vector3()
  function placeLabels() {
    const width = stage.clientWidth
    const height = stage.clientHeight
    const occupied = []
    for (const { element, position, id } of labels) {
      const node = nodes.get(id)
      const anchor = position()
      if (!anchor || (node && (!node.mesh.visible || node.material.opacity < 0.5))) {
        element.style.visibility = 'hidden'
        continue
      }
      point.copy(anchor)
      if (node) point.y += node.metrics.h / 2
      point.project(camera)
      const w = element.offsetWidth
      const h = element.offsetHeight
      const x = Math.round((point.x + 1) * width / 2 - w / 2)
      const y = Math.round((1 - point.y) * height / 2 - h - 5)
      const fits = point.z >= -1 && point.z <= 1 && x >= 0 && x + w <= width && y >= 0 && y + h <= height
      const overlaps = occupied.some(r => x < r.right && x + w > r.left && y < r.bottom && y + h > r.top)
      element.style.visibility = fits && !overlaps ? 'visible' : 'hidden'
      if (fits && !overlaps) {
        occupied.push({ left: x - 5, right: x + w + 5, top: y - 4, bottom: y + h + 4 })
        element.style.transform = `translate(${x}px, ${y}px)`
      }
    }
  }

  // --------------------------------------------------------------- nodes
  for (const component of DATA.components) {
    const layer = DATA.layers[component.layer]
    const metrics = boxMetrics(component)
    const geometry = new THREE.BoxGeometry(metrics.w, metrics.h, metrics.d)
    const material = new THREE.MeshStandardMaterial({
      color: layer.color,
      roughness: 0.66,
      metalness: 0.1,
      transparent: true,
      opacity: 0.97,
      flatShading: true,
    })
    const mesh = new THREE.Mesh(geometry, material)
    mesh.position.copy(stackPositions.get(component.id))
    mesh.userData.nodeId = component.id

    const outlineMaterial = new THREE.LineBasicMaterial({
      color: 0x0c121c,
      transparent: true,
      opacity: 0.82,
    })
    const outline = new THREE.LineSegments(new THREE.EdgesGeometry(geometry), outlineMaterial)
    mesh.add(outline)

    makeLabel(`${component.label} · ${languageLabel(component)}`, layer.color, () => mesh.position, component.id)
    nodeGroup.add(mesh)
    const node = {
      ...component,
      layerColor: layer.color,
      metrics,
      mesh,
      material,
      outlineMaterial,
    }
    nodes.set(component.id, node)
    nodeList.push(node)
  }

  // --------------------------------------------------------------- slabs
  for (const spec of slabSpecs) {
    const group = new THREE.Group()
    group.position.set(0, spec.y, 0)
    const planeGeometry = new THREE.PlaneGeometry(spec.halfW * 2, spec.halfD * 2)
    const planeMaterial = new THREE.MeshBasicMaterial({
      color: spec.layer.color,
      transparent: true,
      opacity: 0.075,
      depthWrite: false,
      side: THREE.DoubleSide,
    })
    const plane = new THREE.Mesh(planeGeometry, planeMaterial)
    plane.rotation.x = -Math.PI / 2
    group.add(plane)

    const borderPoints = [
      new THREE.Vector3(-spec.halfW, 0.012, -spec.halfD),
      new THREE.Vector3(spec.halfW, 0.012, -spec.halfD),
      new THREE.Vector3(spec.halfW, 0.012, spec.halfD),
      new THREE.Vector3(-spec.halfW, 0.012, spec.halfD),
    ]
    const borderGeometry = new THREE.BufferGeometry().setFromPoints(borderPoints)
    const borderMaterial = new THREE.LineBasicMaterial({
      color: spec.layer.color,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
    })
    group.add(new THREE.LineLoop(borderGeometry, borderMaterial))

    const anchor = new THREE.Vector3(-spec.halfW, spec.y, spec.halfD)
    makeLabel(`${spec.layer.short} · ${spec.layer.name}`, spec.layer.color, () => group.visible ? anchor : null)
    slabGroup.add(group)
    spec.group = group
  }

  // --------------------------------------------------------------- rings
  for (const spec of ringSpecs) {
    const points = []
    const segments = 96
    for (let i = 0; i < segments; i += 1) {
      const angle = (i / segments) * Math.PI * 2
      points.push(new THREE.Vector3(Math.cos(angle) * spec.radius, 0, Math.sin(angle) * spec.radius))
    }
    const geometry = new THREE.BufferGeometry().setFromPoints(points)
    const material = new THREE.LineBasicMaterial({
      color: spec.layer.color,
      transparent: true,
      opacity: 0.42,
      depthWrite: false,
    })
    const ring = new THREE.LineLoop(geometry, material)
    ring.position.y = spec.y
    ringGroup.add(ring)
    spec.line = ring
  }
  slabGroup.visible = true
  ringGroup.visible = false

  // --------------------------------------------------------------- edges
  const edgeObjects = DATA.edges.map((edge, index) => {
    const kindInfo = DATA.edgeKinds[edge.kind] ?? { color: '#c9c2ae' }
    const positions = new Float32Array(EDGE_SEGMENTS * 3)
    const geometry = new THREE.BufferGeometry()
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3))
    const material = new THREE.LineBasicMaterial({
      color: kindInfo.color,
      transparent: true,
      opacity: edge.kind === 'import' ? 0.24 : 0.55,
      depthWrite: false,
    })
    const line = new THREE.Line(geometry, material)
    line.frustumCulled = false
    edgeGroup.add(line)

    let particle = null
    let particleMaterial = null
    if (edge.kind !== 'import') {
      particleMaterial = new THREE.MeshBasicMaterial({
        color: kindInfo.color,
        transparent: true,
        opacity: 0.95,
        depthWrite: false,
      })
      particle = new THREE.Mesh(new THREE.SphereGeometry(0.18, 8, 8), particleMaterial)
      particleGroup.add(particle)
    }
    return {
      ...edge,
      positions,
      line,
      material,
      particle,
      particleMaterial,
      offset: (index * 0.173) % 1,
      speed: 0.16 + (index % 7) * 0.032,
    }
  })

  function updateEdges(time) {
    for (const edge of edgeObjects) {
      if (!edge.line.visible) {
        if (edge.particle !== null) edge.particle.visible = false
        continue
      }
      const fromNode = nodes.get(edge.from)
      const toNode = nodes.get(edge.to)
      if (!fromNode || !toNode) continue
      const a = fromNode.mesh.position
      const b = toNode.mesh.position
      const dx = b.x - a.x
      const dy = b.y - a.y
      const dz = b.z - a.z
      const distance = Math.sqrt(dx * dx + dy * dy + dz * dz)
      const midX = (a.x + b.x) / 2
      const midY = (a.y + b.y) / 2 + Math.max(1.35, distance * 0.16)
      const midZ = (a.z + b.z) / 2
      const pos = edge.positions
      for (let k = 0; k < EDGE_SEGMENTS; k += 1) {
        const t = k / (EDGE_SEGMENTS - 1)
        const s = 1 - t
        pos[k * 3] = s * s * a.x + 2 * s * t * midX + t * t * b.x
        pos[k * 3 + 1] = s * s * a.y + 2 * s * t * midY + t * t * b.y
        pos[k * 3 + 2] = s * s * a.z + 2 * s * t * midZ + t * t * b.z
      }
      edge.line.geometry.attributes.position.needsUpdate = true
      if (edge.particle !== null && edge.particle.visible) {
        const t = (time * edge.speed + edge.offset) % 1
        const s = 1 - t
        edge.particle.position.set(
          s * s * a.x + 2 * s * t * midX + t * t * b.x,
          s * s * a.y + 2 * s * t * midY + t * t * b.y,
          s * s * a.z + 2 * s * t * midZ + t * t * b.z,
        )
      }
    }
  }

  // --------------------------------------------------------------- state
  let viewMode = null
  let hoverId = null
  let transition = null
  let visibleIds, visibleLayers, neighbors

  function applyState() {
    const selected = selectedId !== null ? nodes.get(selectedId) : null
    const priority = label => label.id && label.id === selectedId ? 0 : label.id ? 2 : 1
    labels.sort((a, b) => priority(a) - priority(b))
    for (const node of nodeList) {
      const visible = visibleIds.has(node.id)
      node.mesh.visible = visible
      if (!visible) continue
      const isSelected = selectedId === node.id
      const isNeighbor = neighbors.has(node.id)
      const isHovered = hoverId === node.id

      let opacity = 0.97
      let outlineOpacity = 0.82
      let emissiveHex = 0x000000
      let emissiveIntensity = 0

      if (selected !== null) {
        if (isSelected) {
          opacity = 1
          emissiveHex = 0xffb547
          emissiveIntensity = 0.55
          outlineOpacity = 0.95
        } else if (isNeighbor) {
          opacity = 0.98
          outlineOpacity = 0.9
        } else {
          opacity = 0.16
          outlineOpacity = 0.22
        }
      } else if (isHovered) {
        emissiveHex = 0xffb547
        emissiveIntensity = 0.18
      }

      node.material.opacity = opacity
      node.material.emissive.setHex(emissiveHex)
      node.material.emissiveIntensity = emissiveIntensity
      node.outlineMaterial.opacity = outlineOpacity
    }

    for (const spec of slabSpecs) {
      spec.group.visible = viewMode === 'stack' && visibleLayers.has(spec.layerIndex)
    }
    for (const spec of ringSpecs) {
      spec.line.visible = viewMode === 'radial' && visibleLayers.has(spec.layerIndex)
    }

    for (const edge of edgeObjects) {
      const fromNode = nodes.get(edge.from)
      const toNode = nodes.get(edge.to)
      const visible =
        fromNode !== undefined &&
        toNode !== undefined &&
        fromNode.mesh.visible && toNode.mesh.visible
      edge.line.visible = visible
      let edgeOpacity = edge.kind === 'import' ? 0.24 : edge.kind === 'external' ? 0.62 : 0.5
      let particleVisible = visible && edge.particle !== null
      if (selected !== null) {
        const incident = edge.from === selectedId || edge.to === selectedId
        if (incident) {
          edgeOpacity = 0.92
        } else {
          edgeOpacity = 0.035
          particleVisible = false
        }
      }
      edge.material.opacity = edgeOpacity
      if (edge.particle !== null) {
        edge.particle.visible = particleVisible
        if (edge.particleMaterial !== null) {
          edge.particleMaterial.opacity = particleVisible ? 0.95 : 0
        }
      }
    }
  }

  function setAutoRotate(enabled) {
    controls.autoRotate = enabled && !reducedMotion
    if (rotateButton !== null) {
      rotateButton.disabled = reducedMotion
      rotateButton.setAttribute('aria-pressed', String(controls.autoRotate))
    }
  }

  if (rotateButton !== null) {
    rotateButton.addEventListener('click', () => setAutoRotate(!controls.autoRotate))
  }

  // --------------------------------------------------------------- camera
  function computeFit(mode) {
    const positions = mode === 'stack' ? stackPositions : radialPositions
    const points = []
    let minX = Infinity
    let maxX = -Infinity
    let minY = Infinity
    let maxY = -Infinity
    let minZ = Infinity
    let maxZ = -Infinity
    const include = (x, y, z) => {
      points.push(new THREE.Vector3(x, y, z))
      if (x < minX) minX = x
      if (x > maxX) maxX = x
      if (y < minY) minY = y
      if (y > maxY) maxY = y
      if (z < minZ) minZ = z
      if (z > maxZ) maxZ = z
    }
    const includeBox = (cx, cy, cz, hx, hy, hz) => {
      for (const x of [cx - hx, cx + hx]) {
        for (const y of [cy - hy, cy + hy]) {
          for (const z of [cz - hz, cz + hz]) include(x, y, z)
        }
      }
    }

    for (const node of nodeList) {
      const p = positions.get(node.id)
      const m = node.metrics
      includeBox(p.x, p.y, p.z, m.w / 2, m.h / 2 + 2, m.d / 2)
    }
    if (mode === 'stack') {
      for (const spec of slabSpecs) {
        for (const x of [-spec.halfW, spec.halfW]) {
          for (const z of [-spec.halfD, spec.halfD]) include(x, spec.y, z)
        }
        includeBox(-spec.halfW, spec.y, spec.halfD, 4, 1, 0.35)
      }
    } else {
      for (const spec of ringSpecs) {
        const samples = 48
        for (let i = 0; i < samples; i += 1) {
          const angle = (i / samples) * Math.PI * 2
          include(Math.cos(angle) * spec.radius, spec.y, Math.sin(angle) * spec.radius)
        }
      }
    }

    const center = new THREE.Vector3((minX + maxX) / 2, (minY + maxY) / 2, (minZ + maxZ) / 2)
    const aspect = Math.max(0.4, stage.clientWidth / Math.max(1, stage.clientHeight))
    const halfFovV = THREE.MathUtils.degToRad(camera.fov) / 2
    const tanV = Math.tan(halfFovV)
    const tanH = tanV * aspect
    const dir =
      mode === 'stack'
        ? new THREE.Vector3(0.55, 0.38, 0.74).normalize()
        : new THREE.Vector3(0.08, 0.9, 0.42).normalize()
    const forward = dir.clone().negate()
    const upWorld = new THREE.Vector3(0, 1, 0)
    const right = new THREE.Vector3().crossVectors(forward, upWorld).normalize()
    const upCam = new THREE.Vector3().crossVectors(right, forward).normalize()
    let distance = 0
    const relative = new THREE.Vector3()
    for (const point of points) {
      relative.subVectors(point, center)
      const along = relative.dot(dir)
      const x = Math.abs(relative.dot(right))
      const y = Math.abs(relative.dot(upCam))
      distance = Math.max(distance, along + x / tanH, along + y / tanV)
    }
    distance = Math.max(24, distance * 1.05)
    return {
      center,
      position: center.clone().addScaledVector(dir, distance),
    }
  }

  function startViewMove(targetMap, fit, animate = true) {
    const fromPositions = new Map()
    for (const [id, node] of nodes) fromPositions.set(id, node.mesh.position.clone())
    const cameraFrom = camera.position.clone()
    const targetFrom = controls.target.clone()
    const cameraTo = fit.position
    const targetTo = fit.center

    if (!animate || reducedMotion) {
      for (const [id, node] of nodes) node.mesh.position.copy(targetMap.get(id))
      camera.position.copy(cameraTo)
      controls.target.copy(targetTo)
      camera.lookAt(targetTo)
      controls.enabled = true
      controls.update()
      transition = null
      return
    }

    controls.enabled = false
    transition = {
      elapsed: 0,
      duration: 0.86,
      fromPositions,
      toPositions: targetMap,
      cameraFrom,
      cameraTo,
      targetFrom,
      targetTo,
    }
  }

  function resetView() {
    const targetMap = viewMode === 'stack' ? stackPositions : radialPositions
    startViewMove(targetMap, computeFit(viewMode), true)
  }
  if (resetButton !== null) resetButton.addEventListener('click', resetView)

  function focusNode(id) {
    const node = nodes.get(id)
    if (!node) return
    const positions = viewMode === 'stack' ? stackPositions : radialPositions
    const target = positions.get(id).clone()
    const direction = new THREE.Vector3().subVectors(camera.position, controls.target).normalize()
    const fitDistance = Math.max(24, Math.min(52, 16 + node.metrics.size * 9))
    const position = target.clone().addScaledVector(direction, fitDistance)
    startViewMove(positions, { center: target, position }, true)
  }

  // --------------------------------------------------------------- pointer
  const raycaster = new THREE.Raycaster()
  const pointer = new THREE.Vector2()
  let pointerDown = null

  function pickNode(clientX, clientY) {
    const rect = renderer.domElement.getBoundingClientRect()
    if (rect.width === 0 || rect.height === 0) return null
    pointer.x = ((clientX - rect.left) / rect.width) * 2 - 1
    pointer.y = -((clientY - rect.top) / rect.height) * 2 + 1
    raycaster.setFromCamera(pointer, camera)
    const candidates = []
    for (const node of nodeList) {
      if (node.mesh.visible) candidates.push(node.mesh)
    }
    const hits = raycaster.intersectObjects(candidates, false)
    return hits.length > 0 ? hits[0].object.userData.nodeId : null
  }

  function updateTooltip(event, nodeId) {
    if (tooltip === null) return
    if (nodeId === null) {
      tooltip.hidden = true
      return
    }
    const node = nodes.get(nodeId)
    if (!node) {
      tooltip.hidden = true
      return
    }
    const layer = DATA.layers[node.layer]
    const loc = node.external ? 'external boundary' : `${fmt(node.loc)} LOC`
    tooltip.innerHTML = `<strong>${escapeHtml(node.label)}</strong><span>${escapeHtml(layer.short)} · ${languageLabel(node)} · ${escapeHtml(loc)}</span>`
    const stageRect = stage.getBoundingClientRect()
    tooltip.hidden = false
    const x = event.clientX - stageRect.left + 14
    const y = event.clientY - stageRect.top + 12
    tooltip.style.left = `${Math.min(x, Math.max(8, stageRect.width - 220))}px`
    tooltip.style.top = `${Math.min(y, Math.max(8, stageRect.height - 64))}px`
  }

  renderer.domElement.addEventListener('pointermove', (event) => {
    if (transition !== null) return
    const id = pickNode(event.clientX, event.clientY)
    if (id !== hoverId) {
      hoverId = id
      renderer.domElement.style.cursor = id === null ? '' : 'pointer'
      applyState()
    }
    updateTooltip(event, id)
  })
  renderer.domElement.addEventListener('pointerleave', () => {
    if (hoverId !== null) {
      hoverId = null
      applyState()
    }
    if (tooltip !== null) tooltip.hidden = true
  })
  renderer.domElement.addEventListener('pointerdown', (event) => {
    pointerDown = { x: event.clientX, y: event.clientY }
  })
  renderer.domElement.addEventListener('pointerup', (event) => {
    if (pointerDown === null) return
    const moved = Math.hypot(event.clientX - pointerDown.x, event.clientY - pointerDown.y)
    pointerDown = null
    if (moved > 6) return
    const id = pickNode(event.clientX, event.clientY)
    selectNode(id, renderer.domElement)
  })
  renderer.domElement.addEventListener('dblclick', (event) => {
    const id = pickNode(event.clientX, event.clientY)
    if (id !== null) {
      selectNode(id, renderer.domElement)
      focusNode(id)
    }
  })

  document.addEventListener('keydown', (event) => {
    if (sceneView.hidden) return
    const target = event.target
    if (target instanceof Element) {
      const tag = target.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || tag === 'BUTTON' || tag === 'SUMMARY' || target.isContentEditable) {
        return
      }
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return
    if (event.key === 'r' || event.key === 'R') {
      resetView()
    } else if (event.key === ' ') {
      event.preventDefault()
      setAutoRotate(!controls.autoRotate)
    }
  })

  // --------------------------------------------------------------- render
  function resize() {
    const width = Math.max(1, stage.clientWidth)
    const height = Math.max(1, stage.clientHeight)
    renderer.setSize(width, height, false)
    camera.aspect = width / height
    camera.updateProjectionMatrix()
  }

  function easeInOutCubic(t) {
    return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2
  }

  function updateTransition(dt) {
    if (transition === null) return
    transition.elapsed += dt
    const t = Math.min(1, transition.elapsed / transition.duration)
    const eased = easeInOutCubic(t)
    for (const [id, node] of nodes) {
      const from = transition.fromPositions.get(id)
      const to = transition.toPositions.get(id)
      if (from !== undefined && to !== undefined) {
        node.mesh.position.lerpVectors(from, to, eased)
      }
    }
    camera.position.lerpVectors(transition.cameraFrom, transition.cameraTo, eased)
    controls.target.lerpVectors(transition.targetFrom, transition.targetTo, eased)
    camera.lookAt(controls.target)
    if (t >= 1) {
      transition = null
      controls.enabled = true
      controls.update()
    }
  }

  const resizeObserver = new ResizeObserver(() => {
    if (!sceneView.hidden) resize()
  })
  resizeObserver.observe(stage)
  setAutoRotate(false)
  let frameId
  let lastTime = performance.now()
  let elapsed = 0
  function frame(now) {
    const dt = Math.min((now - lastTime) / 1000, 0.05)
    lastTime = now
    elapsed += dt
    updateTransition(dt)
    if (controls.enabled) controls.update()
    updateEdges(elapsed)
    renderer.render(scene, camera)
    placeLabels()
    frameId = requestAnimationFrame(frame)
  }

  function update(mode, ids, layers, related) {
    if (sceneView.hidden) {
      cancelAnimationFrame(frameId)
      frameId = null
      setAutoRotate(false)
      return
    }
    visibleIds = ids
    visibleLayers = layers
    neighbors = related
    if (!frameId) {
      resize()
      frameId = requestAnimationFrame(frame)
    }
    if (mode !== viewMode) {
      const targetMap = mode === 'stack' ? stackPositions : radialPositions
      startViewMove(targetMap, computeFit(mode), viewMode !== null)
      viewMode = mode
    }
    applyState()
  }
  return { update, focusNode }
}
