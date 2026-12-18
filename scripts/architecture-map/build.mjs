#!/usr/bin/env node
/*
 * Build the standalone Three.js architecture map preview.
 *
 *   node scripts/architecture-map/build.mjs [--out docs/architecture-map-preview.html]
 *
 * The source map (main.js + data.mjs) stays in the repo. This script resolves
 * non-test LOC/file counts from the repository, injects the data, bundles
 * Three.js locally with the repo's esbuild, and writes one self-contained HTML
 * file with no network requests.
 */
import { build } from 'esbuild'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { components, edges, edgeKinds, layers } from './data.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REPO = path.resolve(HERE, '..', '..')
const args = process.argv.slice(2)
const outIndex = args.indexOf('--out')
const OUT = path.resolve(REPO, outIndex >= 0 ? args[outIndex + 1] : 'docs/architecture-map-preview.html')

const languageByExtension = {
  '.ts': 'TypeScript', '.tsx': 'TypeScript', '.rs': 'Rust',
  '.js': 'JavaScript', '.mjs': 'JavaScript', '.html': 'HTML', '.css': 'CSS',
}
const TEST_RE = /\.(test|spec)\.(ts|tsx|js|mjs)$/
const FIXTURE_RE = /\.fixtures?\.ts$/
const RUST_TEST_NAMES = new Set(['tests.rs', 'smoke_tests.rs'])

function lineCount(file) {
  const text = fs.readFileSync(file, 'utf8')
  if (text.length === 0) return 0
  return text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
}

function shouldCount(file, rootKind) {
  const base = path.basename(file)
  if (rootKind === 'src') {
    if (!/\.(ts|tsx)$/.test(base)) return false
    if (TEST_RE.test(base) || FIXTURE_RE.test(base)) return false
    return true
  }
  if (rootKind === 'rust') {
    if (!base.endsWith('.rs')) return false
    if (RUST_TEST_NAMES.has(base)) return false
    if (file.includes(`${path.sep}tests${path.sep}`)) return false
    return true
  }
  if (rootKind === 'scripts') {
    if (!/\.(mjs|js|ts)$/.test(base)) return false
    if (TEST_RE.test(base)) return false
    return true
  }
  return true
}

function walkDir(dir, rootKind, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'target') continue
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) walkDir(full, rootKind, out)
    else if (shouldCount(full, rootKind)) out.push(full)
  }
  return out
}

function rootKindFor(rel) {
  if (rel.startsWith('src/')) return 'src'
  if (rel.startsWith('src-tauri/')) return 'rust'
  if (rel.startsWith('scripts/')) return 'scripts'
  return 'explicit'
}

function resolvePathPattern(pattern) {
  const abs = path.join(REPO, pattern)
  const wildcard = pattern.includes('*')
  if (wildcard) {
    const dir = path.dirname(abs)
    if (!fs.existsSync(dir)) {
      throw new Error(`architecture map directory does not exist: ${pattern}`)
    }
    const matcher = new RegExp(
      '^' + path.basename(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
    )
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && matcher.test(entry.name))
      .map((entry) => path.join(dir, entry.name))
      .filter((file) => shouldCount(file, rootKindFor(path.relative(REPO, file))))
  }
  if (!fs.existsSync(abs)) {
    throw new Error(`architecture map path does not exist: ${pattern}`)
  }
  const stat = fs.statSync(abs)
  if (stat.isDirectory()) {
    return walkDir(abs, rootKindFor(pattern))
  }
  if (stat.isFile()) {
    if (shouldCount(abs, rootKindFor(pattern))) return [abs]
    return []
  }
  return []
}

const assigned = new Map()
const resolved = components.map((component) => {
  const files = []
  for (const pattern of component.paths ?? []) {
    for (const file of resolvePathPattern(pattern)) {
      const rel = path.relative(REPO, file).split(path.sep).join('/')
      if (assigned.has(rel)) {
        throw new Error(`file assigned to two components: ${rel} (${assigned.get(rel)} + ${component.id})`)
      }
      assigned.set(rel, component.id)
      files.push(file)
    }
  }
  files.sort()
  // Use the same owned files for language totals and block sizing. Key files
  // can include examples or integrations outside a component's source tree.
  const languages = {}
  for (const file of files) {
    const name = languageByExtension[path.extname(file)] ?? 'Other'
    const group = languages[name] ??= { files: 0, loc: 0 }
    group.files += 1
    group.loc += lineCount(file)
  }
  const loc = Object.values(languages).reduce((sum, group) => sum + group.loc, 0)
  return {
    ...component,
    languages,
    loc,
    fileCount: files.length,
    files: files.map((file) => path.relative(REPO, file).split(path.sep).join('/')),
  }
})

// Sanity: every edge endpoint must exist.
const ids = new Set(resolved.map((component) => component.id))
for (const [from, to] of edges) {
  if (!ids.has(from)) throw new Error(`edge from unknown component: ${from}`)
  if (!ids.has(to)) throw new Error(`edge to unknown component: ${to}`)
}

// Unassigned source files are printed as a warning to catch new modules drifting
// out of the map. (They are not fatal so a preview build can still proceed.)
const allSrc = walkDir(path.join(REPO, 'src'), 'src')
const unassigned = allSrc
  .map((file) => path.relative(REPO, file).split(path.sep).join('/'))
  .filter((rel) => !assigned.has(rel))
if (unassigned.length > 0) {
  console.warn(`architecture map: ${unassigned.length} unassigned src file(s):`)
  for (const rel of unassigned.slice(0, 30)) console.warn(`  - ${rel}`)
}

// Repository-wide stats for the HUD (independent of diagram grouping).
const srcFiles = allSrc
const ALL_TEST_FILES = (() => {
  const out = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (entry.name !== 'node_modules' && !entry.name.startsWith('.')) walk(full)
      } else if (/\.(test|spec)\.(ts|tsx)$/.test(entry.name)) out.push(full)
    }
  }
  walk(path.join(REPO, 'src'))
  return out
})()
const sourceLoc = srcFiles.reduce((sum, file) => sum + lineCount(file), 0)
const testLoc = ALL_TEST_FILES.reduce((sum, file) => sum + lineCount(file), 0)

const rustAll = [
  ...walkDir(path.join(REPO, 'src-tauri', 'src'), 'rust'),
  ...walkDir(path.join(REPO, 'src-tauri', 'crates'), 'rust'),
]
const rustLoc = rustAll.reduce((sum, file) => sum + lineCount(file), 0)

const meta = {
  componentCount: resolved.length,
  relationCount: edges.length,
  sourceFiles: srcFiles.length,
  sourceLoc,
  testFiles: ALL_TEST_FILES.length,
  testLoc,
  rustFiles: rustAll.length,
  rustLoc,
  layerCount: layers.length,
  unassigned: unassigned.length,
}

const archData = {
  layers,
  components: resolved,
  edges: edges.map(([from, to, kind]) => ({ from, to, kind })),
  edgeKinds,
  meta,
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}
function fmt(n) {
  return Number(n).toLocaleString('en-US')
}

const staticRows = layers
  .map((layer, index) => {
    const members = resolved.filter((component) => component.layer === index)
    const total = members.reduce((sum, component) => sum + component.loc, 0)
    return `<tr>
      <th scope="row"><span class="swatch" style="background:${layer.color}"></span>${escapeHtml(layer.short)} · ${escapeHtml(layer.name)}</th>
      <td><ul class="static-list">${members
        .map(
          (component) =>
            `<li><strong>${escapeHtml(component.label)}</strong> <span class="muted">${component.external ? 'external boundary' : `${Object.keys(component.languages).join(' + ')} · ${fmt(component.loc)} LOC`}</span><br><span class="muted">${escapeHtml(component.desc)}</span></li>`,
        )
        .join('')}</ul></td>
      <td class="num">${fmt(total)}</td>
    </tr>`
  })
  .join('\n')

const css = fs.readFileSync(path.join(HERE, 'preview.css'), 'utf8')
const template = fs.readFileSync(path.join(HERE, 'preview.html'), 'utf8')

const bundled = await build({
  entryPoints: [path.join(HERE, 'main.js')],
  bundle: true,
  format: 'iife',
  platform: 'browser',
  target: ['es2020'],
  minify: true,
  legalComments: 'eof',
  write: false,
  define: { __ARCH_DATA__: JSON.stringify(archData) },
})
const script = bundled.outputFiles[0].text

const html = template
  .replace('/*__CSS__*/', () => css)
  .replace('<!--__SCRIPT__-->', () => `<script>\n${script}\n</script>`)
  .replaceAll('<!--__STATIC_ROWS__-->', () => staticRows)
  .replaceAll('__LAYER_COUNT__', () => String(meta.layerCount))
  .replaceAll('__COMPONENT_COUNT__', () => String(meta.componentCount))
  .replaceAll('__RELATION_COUNT__', () => String(meta.relationCount))
  .replaceAll('__SOURCE_FILES__', () => fmt(meta.sourceFiles))
  .replaceAll('__SOURCE_LOC__', () => fmt(meta.sourceLoc))
  .replaceAll('__TEST_FILES__', () => fmt(meta.testFiles))
  .replaceAll('__TEST_LOC__', () => fmt(meta.testLoc))
  .replaceAll('__RUST_LOC__', () => fmt(meta.rustLoc))

fs.mkdirSync(path.dirname(OUT), { recursive: true })
fs.writeFileSync(OUT, html)
console.log(
  `architecture map preview built: ${path.relative(REPO, OUT)} (${(html.length / 1024).toFixed(0)} KB, ${meta.componentCount} components, ${meta.relationCount} relations)`,
)
console.log(
  `repo stats: ${meta.sourceFiles} src files / ${fmt(meta.sourceLoc)} LOC · ${meta.testFiles} tests / ${fmt(meta.testLoc)} LOC · ${meta.rustFiles} rust files / ${fmt(meta.rustLoc)} LOC`,
)
