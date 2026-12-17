/**
 * Zero-dependency static manual generator for Lowpoly Modler.
 *
 * Source lives in `manual/`:
 *   - `manual/manual.config.json` — site metadata and ordered sections
 *   - `manual/pages/**\/*.html` — page fragments with metadata comments
 *   - `manual/assets/**` — copied to `dist/assets/**`
 *   - `manual/static/**` — copied to `dist/**` (downloads, extra files)
 *
 * Generated pages wrap authored fragments in the shared shell (header,
 * responsive sidebar/TOC, breadcrumb, prev/next and footer), rewrite
 * root-relative links to page-relative URLs, emit a search index, and
 * strictly validate metadata, structure, anchors, links, assets and image
 * alt text. Node.js built-ins only; output is deterministic.
 */
import {
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer as createHttpServer } from 'node:http'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const THIS_FILE = fileURLToPath(import.meta.url)
export const DEFAULT_ROOT = path.resolve(path.dirname(THIS_FILE), '..')
export const DEFAULT_MANUAL_DIR = path.join(DEFAULT_ROOT, 'manual')
export const DEFAULT_OUT_DIR = path.join(DEFAULT_ROOT, 'dist')
export const PAGE_BASE = '/lowpoly-modler/'
export const APP_BASE = '/lowpoly-modler/app/'

const SITE_PLACEHOLDER = 'Lowpoly Modler Manual'
const METADATA_KEYS = new Set([
  'title',
  'description',
  'section',
  'order',
  'slug',
  'navTitle',
])
const RESERVED_IDS = new Set([
  'manual-skip',
  'manual-header',
  'manual-sidebar',
  'manual-main',
  'manual-breadcrumb',
  'manual-pager',
  'manual-footer',
  'manual-nav-toggle',
  'manual-search-input',
  'manual-search-results',
  'manual-search-status',
])
const MANIFEST_NAME = '.manual-build-manifest.json'
const SLUG_SEGMENT = /^[a-z0-9][a-z0-9._-]*$/
const SLUG_FORBIDDEN_ROOTS = new Set(['app', 'assets'])

export class ManualValidationError extends Error {
  constructor(errors) {
    const list = [...errors]
    super(
      `Manual validation failed with ${list.length} error${list.length === 1 ? '' : 's'}:\n${list
        .map((entry) => `  - ${entry}`)
        .join('\n')}`,
    )
    this.name = 'ManualValidationError'
    this.errors = list
  }
}

function toPosix(filePath) {
  return filePath.split(path.sep).join('/')
}

function walkFiles(dir) {
  if (!existsSync(dir)) return []
  const files = []
  const visit = (current, prefix) => {
    const entries = readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue
      const full = path.join(current, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) {
        visit(full, rel)
      } else if (entry.isFile()) {
        files.push(rel)
      }
    }
  }
  visit(dir, '')
  return files.sort()
}

function decodeEntities(value) {
  return value
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) =>
      String.fromCodePoint(Number.parseInt(hex, 16)),
    )
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec)))
    .replace(/&nbsp;/g, ' ')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&')
}

function stripTags(html) {
  return decodeEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

function escapeAttr(value) {
  return escapeHtml(value).replace(/"/g, '&quot;')
}

function parseAttributes(tag) {
  const attrs = new Map()
  const inner = tag
    .replace(/^<\s*\/?\s*[^\s/>]+/, '')
    .replace(/\/?>$/, '')
  const attrRe =
    /([a-zA-Z_:][a-zA-Z0-9_:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let match
  while ((match = attrRe.exec(inner)) !== null) {
    const name = match[1].toLowerCase()
    if (attrs.has(name)) continue
    const value = match[2] ?? match[3] ?? match[4] ?? ''
    attrs.set(name, decodeEntities(value))
  }
  return attrs
}

function replaceAttribute(tag, name, value) {
  const attrRe = new RegExp(
    `(\\b${name}\\s*=\\s*)(?:"[^"]*"|'[^']*'|[^\\s>]+)`,
    'i',
  )
  if (!attrRe.test(tag)) return tag
  return tag.replace(attrRe, (_, prefix) => `${prefix}"${escapeAttr(value)}"`)
}

function compareText(a, b) {
  const left = a.toLowerCase()
  const right = b.toLowerCase()
  return left < right ? -1 : left > right ? 1 : 0
}

function slugifyHeading(text) {
  const base = stripTags(text)
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
  return base === '' ? 'section' : base
}

function normalizeSlug(slug) {
  if (slug === '') return ''
  return slug.replace(/^\/+|\/+$/g, '')
}

function validateSlug(slug, label, errors) {
  if (slug === '') return true
  const segments = slug.split('/')
  if (segments.some((segment) => !SLUG_SEGMENT.test(segment))) {
    errors.push(
      `${label}: invalid slug "${slug}" (use lowercase letters, digits, ".", "_" or "-" per path segment)`,
    )
    return false
  }
  if (SLUG_FORBIDDEN_ROOTS.has(segments[0])) {
    errors.push(
      `${label}: slug "${slug}" uses the reserved "${segments[0]}" prefix`,
    )
    return false
  }
  return true
}

function readConfig(manualDir, errors) {
  const configPath = path.join(manualDir, 'manual.config.json')
  if (!existsSync(configPath)) {
    errors.push(`missing ${toPosix(path.relative(process.cwd(), configPath))}`)
    return null
  }
  let config
  try {
    config = JSON.parse(readFileSync(configPath, 'utf8'))
  } catch (error) {
    errors.push(
      `manual.config.json: invalid JSON (${error instanceof Error ? error.message : String(error)})`,
    )
    return null
  }
  if (config === null || typeof config !== 'object' || Array.isArray(config)) {
    errors.push('manual.config.json: expected a JSON object')
    return null
  }
  const site = config.site
  if (site === null || typeof site !== 'object' || Array.isArray(site)) {
    errors.push('manual.config.json: site object is required')
    return null
  }
  for (const key of ['title', 'description']) {
    if (typeof site[key] !== 'string' || site[key].trim() === '') {
      errors.push(`manual.config.json: site.${key} is required`)
    }
  }
  if (site.appHref === undefined) site.appHref = 'app/'
  if (typeof site.appHref !== 'string' || !site.appHref.startsWith('app/')) {
    errors.push('manual.config.json: site.appHref must be a root-relative app/ path')
  }
  for (const key of ['repoUrl', 'pagesUrl']) {
    if (site[key] !== undefined && typeof site[key] !== 'string') {
      errors.push(`manual.config.json: site.${key} must be a string`)
    }
  }
  if (typeof site.pagesUrl === 'string' && !site.pagesUrl.endsWith('/')) {
    site.pagesUrl = `${site.pagesUrl}/`
  }
  if (!Array.isArray(config.sections) || config.sections.length === 0) {
    errors.push('manual.config.json: sections must be a non-empty array')
    return null
  }
  const seenIds = new Set()
  const seenSlugs = new Set()
  const sections = []
  config.sections.forEach((section, index) => {
    const label = `manual.config.json: sections[${index}]`
    if (section === null || typeof section !== 'object' || Array.isArray(section)) {
      errors.push(`${label}: expected an object`)
      return
    }
    for (const key of ['id', 'slug', 'title', 'summary']) {
      if (typeof section[key] !== 'string' || section[key].trim() === '') {
        errors.push(`${label}: ${key} is required`)
      }
    }
    if (typeof section.id === 'string') {
      if (!/^[a-z0-9][a-z0-9-]*$/.test(section.id)) {
        errors.push(`${label}: invalid section id "${section.id}"`)
      }
      if (seenIds.has(section.id)) {
        errors.push(`${label}: duplicate section id "${section.id}"`)
      }
      seenIds.add(section.id)
    }
    const slug = normalizeSlug(String(section.slug ?? ''))
    if (slug !== '') {
      if (slug.includes('/') || !SLUG_SEGMENT.test(slug)) {
        errors.push(`${label}: section slug must be one path segment`)
      }
      if (SLUG_FORBIDDEN_ROOTS.has(slug)) {
        errors.push(`${label}: section slug "${slug}" is reserved`)
      }
      if (seenSlugs.has(slug)) {
        errors.push(`${label}: duplicate section slug "${slug}"`)
      }
      seenSlugs.add(slug)
    }
    const topics = Array.isArray(section.topics) ? section.topics : []
    if (
      section.topics !== undefined &&
      (!Array.isArray(section.topics) ||
        section.topics.some(
          (topic) => typeof topic !== 'string' || topic.trim() === '',
        ))
    ) {
      errors.push(`${label}: topics must be an array of non-empty strings`)
    }
    sections.push({
      id: String(section.id ?? ''),
      slug,
      title: String(section.title ?? ''),
      summary: String(section.summary ?? ''),
      topics: topics.map((topic) => String(topic)),
    })
  })
  return { site, sections }
}

function parseMetadataComment(source, label, errors) {
  const match = /^\uFEFF?\s*<!--([\s\S]*?)-->/.exec(source)
  if (match === null) {
    errors.push(`${label}: missing leading metadata comment`)
    return null
  }
  const metadata = {}
  for (const rawLine of match[1].split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line === '') continue
    const separator = line.indexOf(':')
    if (separator <= 0) {
      errors.push(`${label}: malformed metadata line "${line}"`)
      continue
    }
    const key = line.slice(0, separator).trim()
    const value = line.slice(separator + 1).trim()
    if (!METADATA_KEYS.has(key)) {
      errors.push(`${label}: unknown metadata key "${key}"`)
      continue
    }
    if (Object.hasOwn(metadata, key)) {
      errors.push(`${label}: duplicate metadata key "${key}"`)
      continue
    }
    metadata[key] = value
  }
  return { metadata, body: source.slice(match[0].length).trim() }
}

function defaultSlugFromRelative(relative) {
  let slug = relative.replace(/\.html$/, '')
  if (slug === 'index') return ''
  if (slug.endsWith('/index')) slug = slug.slice(0, -'/index'.length)
  return slug
}

function pageOutputPath(slug) {
  return slug === '' ? 'index.html' : `${slug}/index.html`
}

function rootPrefixFor(outputPath) {
  const dir = path.posix.dirname(outputPath)
  if (dir === '.') return ''
  return '../'.repeat(dir.split('/').length)
}

function prepareContent({ content, pageLabel, errors }) {
  const localErrors = []
  let html = content

  if (/<(?:!doctype|html|head|body)\b/i.test(html)) {
    localErrors.push(
      `${pageLabel}: page fragment must not contain a document wrapper (<!doctype>, <html>, <head> or <body>)`,
    )
  }

  const h1Matches = [...html.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
  if (h1Matches.length === 0) {
    localErrors.push(`${pageLabel}: missing <h1>`)
  } else if (h1Matches.length > 1) {
    localErrors.push(`${pageLabel}: expected exactly one <h1>, found ${h1Matches.length}`)
  } else if (stripTags(h1Matches[0][1]) === '') {
    localErrors.push(`${pageLabel}: <h1> must contain text`)
  }

  if (/<h1\b[^>]*>[\s\S]*?<\/h1>[\s\S]*<h1\b/i.test(html)) {
    // handled by count above; kept for clarity
  }

  // Collect explicit ids before auto-generating heading ids so explicit
  // anchors win and generated ids avoid collisions.
  const existingIds = new Set()
  for (const tagMatch of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    const attrs = parseAttributes(tagMatch[0])
    if (!attrs.has('id')) continue
    const id = attrs.get('id').trim()
    if (id === '') {
      localErrors.push(`${pageLabel}: empty id attribute`)
      continue
    }
    if (/\s/.test(id)) {
      localErrors.push(`${pageLabel}: id "${id}" contains whitespace`)
      continue
    }
    if (existingIds.has(id)) {
      localErrors.push(`${pageLabel}: duplicate id "${id}"`)
    }
    existingIds.add(id)
  }

  const usedIds = new Set(existingIds)
  html = html.replace(
    /<h([23])(\s[^>]*)?>([\s\S]*?)<\/h\1>/gi,
    (full, level, rawAttrs, inner) => {
      const attrs = rawAttrs ?? ''
      if (/\bid\s*=/i.test(attrs)) return full
      const base = slugifyHeading(inner)
      let candidate = base
      let suffix = 2
      while (usedIds.has(candidate)) {
        candidate = `${base}-${suffix}`
        suffix += 1
      }
      usedIds.add(candidate)
      return `<h${level}${attrs} id="${escapeAttr(candidate)}">${inner}</h${level}>`
    },
  )

  const ids = new Set()
  for (const tagMatch of html.matchAll(/<[a-zA-Z][^>]*>/g)) {
    const attrs = parseAttributes(tagMatch[0])
    if (!attrs.has('id')) continue
    const id = attrs.get('id').trim()
    if (id === '') continue
    if (ids.has(id)) {
      if (!localErrors.some((entry) => entry.includes(`duplicate id "${id}"`))) {
        localErrors.push(`${pageLabel}: duplicate id "${id}"`)
      }
    }
    if (RESERVED_IDS.has(id)) {
      localErrors.push(`${pageLabel}: id "${id}" collides with a generated shell id`)
    }
    ids.add(id)
  }

  const headings = []
  for (const headingMatch of html.matchAll(
    /<h([23])\b([^>]*)>([\s\S]*?)<\/h\1>/gi,
  )) {
    const attrs = parseAttributes(`<h${headingMatch[1]}${headingMatch[2]}>`)
    const id = attrs.get('id') ?? ''
    const text = stripTags(headingMatch[3])
    if (id !== '' && text !== '') {
      headings.push({ id, text, level: Number(headingMatch[1]) })
    }
  }
  const toc = headings
    .filter((heading) => heading.level === 2)
    .map((heading) => ({ id: heading.id, text: heading.text }))

  const text = stripTags(html)
  errors.push(...localErrors)
  return {
    content: html,
    ids,
    headings,
    toc,
    h1Text: h1Matches.length === 1 ? stripTags(h1Matches[0][1]) : '',
    text: text.length > 6000 ? text.slice(0, 6000) : text,
  }
}

function decodeFragment(fragment) {
  try {
    return decodeURIComponent(fragment)
  } catch {
    return fragment
  }
}

function resolveReference(rawValue, context) {
  const {
    page,
    kind,
    pageMap,
    fileSet,
    rootPrefix,
    label,
    errors,
  } = context
  const value = rawValue.trim()
  const fail = (message) => {
    errors.push(`${label}: ${message} (${rawValue})`)
    return null
  }
  if (value === '') return fail('empty reference')
  if (value.startsWith('#')) {
    if (kind !== 'link') return fail('fragment not allowed on asset reference')
    if (value === '#') return value
    const anchor = decodeFragment(value.slice(1))
    if (!page.ids.has(anchor)) {
      return fail(`broken same-page anchor "#${anchor}"`)
    }
    return value
  }
  if (/^(?:https?:|mailto:|tel:)/i.test(value)) return value
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) {
    return fail('unsupported URL scheme')
  }
  if (value.startsWith('//') || value.startsWith('/')) {
    return fail('use a root-relative path without a leading slash')
  }

  const hashIndex = value.indexOf('#')
  const beforeHash = hashIndex >= 0 ? value.slice(0, hashIndex) : value
  const hash = hashIndex >= 0 ? value.slice(hashIndex) : ''
  const queryIndex = beforeHash.indexOf('?')
  const rawPath = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash
  const query = queryIndex >= 0 ? beforeHash.slice(queryIndex) : ''
  const fragment = hash.startsWith('#') ? decodeFragment(hash.slice(1)) : ''

  if (rawPath === '') {
    return fail('missing path in reference')
  }
  let normalized = rawPath
  while (normalized.startsWith('./')) normalized = normalized.slice(2)
  if (normalized.split('/').includes('..')) {
    return fail('parent-directory traversal is not allowed')
  }
  const hadPath = normalized !== '' && normalized !== '.'
  if (!hadPath) normalized = ''

  if (normalized === '') {
    if (kind !== 'link') return fail('invalid asset path')
    const home = pageMap.get('')
    if (home !== undefined && fragment !== '' && !home.ids.has(fragment)) {
      return fail(`broken anchor "#${fragment}" on home page`)
    }
    return `${rootPrefix || './'}${query}${hash}`
  }

  if (normalized === 'app' || normalized.startsWith('app/')) {
    if (kind !== 'link') return fail('app/ is reserved for editor links')
    const appPath = normalized === 'app' ? 'app/' : normalized
    return `${rootPrefix}${appPath}${query}${hash}`
  }

  if (kind === 'asset') {
    if (!fileSet.has(normalized)) {
      return fail(`broken asset "${normalized}"`)
    }
    return `${rootPrefix}${normalized}${query}${hash}`
  }

  if (normalized.endsWith('/')) {
    const slug = normalized.slice(0, -1)
    const target = pageMap.get(slug)
    if (target === undefined) {
      return fail(`broken internal link "${normalized}"`)
    }
    if (fragment !== '' && !target.ids.has(fragment)) {
      return fail(`broken anchor "#${fragment}" on page "${slug}"`)
    }
    return `${rootPrefix}${normalized}${query}${hash}`
  }

  if (pageMap.has(normalized)) {
    const target = pageMap.get(normalized)
    if (fragment !== '' && !target.ids.has(fragment)) {
      return fail(`broken anchor "#${fragment}" on page "${normalized}"`)
    }
    return `${rootPrefix}${normalized}/${query}${hash}`
  }
  if (fileSet.has(normalized)) {
    if (fragment !== '') {
      return fail(`anchor "#${fragment}" cannot target a file`)
    }
    return `${rootPrefix}${normalized}${query}${hash}`
  }
  return fail(`broken internal link "${normalized}"`)
}

function rewriteReferences({ page, pageMap, fileSet, config, errors, label }) {
  const rootPrefix = rootPrefixFor(page.outputPath)
  let html = page.content

  html = html.replace(/<a\b[^>]*>/gi, (tag) => {
    const attrs = parseAttributes(tag)
    if (!attrs.has('href')) return tag
    const resolved = resolveReference(attrs.get('href'), {
      page,
      kind: 'link',
      pageMap,
      fileSet,
      rootPrefix,
      label,
      errors,
    })
    if (resolved === null) return tag
    return replaceAttribute(tag, 'href', resolved)
  })

  html = html.replace(/<img\b[^>]*>/gi, (tag) => {
    const attrs = parseAttributes(tag)
    if (!attrs.has('alt') || attrs.get('alt').trim() === '') {
      errors.push(`${label}: image is missing non-empty alt text`)
    }
    if (!attrs.has('src') || attrs.get('src').trim() === '') {
      errors.push(`${label}: image is missing a src`)
      return tag
    }
    const resolved = resolveReference(attrs.get('src'), {
      page,
      kind: 'asset',
      pageMap,
      fileSet,
      rootPrefix,
      label,
      errors,
    })
    if (resolved === null) return tag
    return replaceAttribute(tag, 'src', resolved)
  })

  for (const tagMatch of html.matchAll(/<([a-zA-Z][a-zA-Z0-9-]*)\b[^>]*\bsrc\s*=[^>]*>/g)) {
    const tagName = tagMatch[1].toLowerCase()
    if (tagName === 'img') continue
    errors.push(
      `${label}: unsupported <${tagName} src> reference; use manual/assets or generated shell assets`,
    )
  }

  page.content = html
}

function buildAssets(manualDir, errors) {
  const files = new Map()
  const addDirectory = (sourceDir, prefix) => {
    for (const rel of walkFiles(sourceDir)) {
      const outputKey = `${prefix}${rel}`
      if (files.has(outputKey)) {
        errors.push(`duplicate static asset output "${outputKey}"`)
        continue
      }
      files.set(outputKey, readFileSync(path.join(sourceDir, rel)))
    }
  }
  addDirectory(path.join(manualDir, 'assets'), 'assets/')
  addDirectory(path.join(manualDir, 'static'), '')
  for (const required of ['assets/manual.css', 'assets/manual.js']) {
    if (!files.has(required)) {
      errors.push(`manual/assets is missing required shell asset "${required.slice('assets/'.length)}"`)
    }
  }
  return files
}

function renderSectionContent(section, children) {
  const topics = section.topics
    .map((topic) => `        <li>${escapeHtml(topic)}</li>`)
    .join('\n')
  const chapters = children.length === 0
    ? ''
    : `
    <section aria-labelledby="chapters-title">
      <h2 id="chapters-title">Chapters in this section</h2>
      <div class="chapter-grid">
${children
  .map(
    (child) =>
      `        <a class="chapter-card" href="${child.slug}/"><strong>${escapeHtml(child.meta.title)}</strong><span>${escapeHtml(child.meta.description)}</span></a>`,
  )
  .join('\n')}
      </div>
    </section>`
  return `<h1>${escapeHtml(section.title)}</h1>
<p class="lede">${escapeHtml(section.summary)}</p>
<section aria-labelledby="what-this-section-covers-title">
  <h2 id="what-this-section-covers-title">What this section covers</h2>
  <ul class="topic-list">
${topics}
  </ul>
</section>${chapters}`
}

function sortChildPages(pages) {
  return [...pages].sort((a, b) => {
    const orderA = a.meta.order ?? Number.MAX_SAFE_INTEGER
    const orderB = b.meta.order ?? Number.MAX_SAFE_INTEGER
    if (orderA !== orderB) return orderA - orderB
    const title = compareText(a.meta.title, b.meta.title)
    if (title !== 0) return title
    return a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0
  })
}

export function planManual({ manualDir = DEFAULT_MANUAL_DIR } = {}) {
  const errors = []
  const resolvedManualDir = path.resolve(manualDir)
  if (!existsSync(resolvedManualDir) || !statSync(resolvedManualDir).isDirectory()) {
    throw new ManualValidationError([`manual directory not found: ${manualDir}`])
  }
  const config = readConfig(resolvedManualDir, errors)
  if (config === null || errors.length > 0) throw new ManualValidationError(errors)

  const sectionById = new Map(config.sections.map((section) => [section.id, section]))
  const sectionBySlug = new Map(config.sections.map((section) => [section.slug, section]))

  const pagesDir = path.join(resolvedManualDir, 'pages')
  const pageFiles = walkFiles(pagesDir).filter((rel) => rel.endsWith('.html'))
  if (pageFiles.length === 0) errors.push('manual/pages: no page files found')

  const authoredPages = []
  for (const rel of pageFiles) {
    const sourcePath = path.join(pagesDir, rel)
    const label = `manual/pages/${rel}`
    const source = readFileSync(sourcePath, 'utf8')
    const parsed = parseMetadataComment(source, label, errors)
    if (parsed === null) continue
    const meta = parsed.metadata
    for (const key of ['title', 'description', 'section']) {
      if (typeof meta[key] !== 'string' || meta[key].trim() === '') {
        errors.push(`${label}: metadata "${key}" is required`)
      }
    }
    if (typeof meta.slug === 'string' && meta.slug.trim() !== '') {
      meta.slug = normalizeSlug(meta.slug.trim())
    } else {
      delete meta.slug
    }
    if (typeof meta.order === 'string' && meta.order.trim() !== '') {
      const order = Number(meta.order)
      if (!Number.isFinite(order)) {
        errors.push(`${label}: metadata "order" must be a number`)
      } else {
        meta.order = order
      }
    } else {
      delete meta.order
    }
    if (meta.navTitle !== undefined && meta.navTitle.trim() === '') {
      delete meta.navTitle
    }
    const slug =
      meta.slug !== undefined ? meta.slug : defaultSlugFromRelative(rel)
    if (!validateSlug(slug, label, errors)) continue
    if (meta.section === 'home') {
      if (slug !== '') {
        errors.push(`${label}: only manual/pages/index.html may use section "home"`)
      }
    } else if (typeof meta.section === 'string' && !sectionById.has(meta.section)) {
      errors.push(`${label}: unknown section "${meta.section}"`)
    }
    const prepared = prepareContent({ content: parsed.body, pageLabel: label, errors })
    authoredPages.push({
      slug,
      sourceRel: rel,
      label,
      meta: {
        title: meta.title ?? '',
        description: meta.description ?? '',
        section: meta.section ?? '',
        order: meta.order,
        navTitle: meta.navTitle,
      },
      kind: meta.section === 'home' ? 'home' : 'page',
      section: meta.section === 'home' ? null : sectionById.get(meta.section) ?? null,
      outputPath: pageOutputPath(slug),
      ...prepared,
    })
  }

  const homePage = authoredPages.find((page) => page.slug === '')
  if (homePage === undefined) {
    errors.push('manual/pages/index.html: home page is required')
  } else if (homePage.meta.section !== 'home') {
    errors.push('manual/pages/index.html: metadata section must be "home"')
  }
  for (const page of authoredPages) {
    if (page.slug === '' && page !== homePage) {
      errors.push(`${page.label}: duplicate home page slug`)
    }
  }

  const seenSlugs = new Map()
  for (const page of authoredPages) {
    if (seenSlugs.has(page.slug)) {
      errors.push(
        `${page.label}: duplicate page slug "${page.slug}" (also ${seenSlugs.get(page.slug).label})`,
      )
    } else {
      seenSlugs.set(page.slug, page)
    }
  }
  for (const page of authoredPages) {
    const section = sectionBySlug.get(page.slug)
    if (section !== undefined && page.meta.section !== section.id) {
      errors.push(
        `${page.label}: slug "${page.slug}" is the "${section.id}" section landing; metadata section must be "${section.id}"`,
      )
    }
  }

  const authoredBySlug = new Map(authoredPages.map((page) => [page.slug, page]))
  const childPagesBySection = new Map(
    config.sections.map((section) => [section.id, []]),
  )
  for (const page of authoredPages) {
    if (page.kind !== 'page' || page.section === null) continue
    childPagesBySection.get(page.section.id).push(page)
  }

  const allPages = []
  const orderedPages = []
  if (homePage !== undefined) orderedPages.push(homePage)
  for (const section of config.sections) {
    const authoredLanding = authoredBySlug.get(section.slug)
    let landing
    if (authoredLanding !== undefined) {
      landing = authoredLanding
      landing.kind = 'section'
      landing.section = section
      landing.isSectionLanding = true
      landing = landing
    } else {
      const children = sortChildPages(
        childPagesBySection.get(section.id).filter((page) => page !== authoredLanding),
      )
      const content = renderSectionContent(section, children)
      const label = `generated section "${section.id}"`
      const prepared = prepareContent({ content, pageLabel: label, errors })
      landing = {
        slug: section.slug,
        sourceRel: null,
        label,
        meta: {
          title: section.title,
          description: section.summary,
          section: section.id,
          navTitle: section.title,
        },
        kind: 'section',
        section,
        isSectionLanding: true,
        outputPath: pageOutputPath(section.slug),
        ...prepared,
      }
    }
    const children = sortChildPages(
      childPagesBySection.get(section.id).filter((page) => page !== landing),
    )
    if (authoredLanding !== undefined) {
      // Recompute children excluding authored landing (which is stored under section).
      const filtered = children.filter((page) => page !== landing)
      childPagesBySection.set(section.id, filtered)
    } else {
      childPagesBySection.set(section.id, children)
    }
    allPages.push(landing)
    orderedPages.push(landing)
    for (const child of childPagesBySection.get(section.id)) {
      allPages.push(child)
      orderedPages.push(child)
    }
  }

  // Authored pages include home page already in ordered list; ensure all
  // non-section authored pages are reachable.
  for (const page of authoredPages) {
    if (!allPages.includes(page) && page !== homePage) {
      if (orderedPages.includes(page)) continue
      orderedPages.push(page)
      allPages.push(page)
    }
  }
  // Remove duplicate landing references (authored section landing is in both
  // authoredPages and allPages only once).
  const uniqueOrdered = []
  for (const page of orderedPages) {
    if (!uniqueOrdered.includes(page)) uniqueOrdered.push(page)
  }
  const pageMap = new Map(uniqueOrdered.map((page) => [page.slug, page]))

  for (const page of uniqueOrdered) {
    page.documentTitle =
      page === homePage || page.meta.title === config.site.title
        ? config.site.title
        : `${page.meta.title} — ${config.site.title}`
  }

  const assetFiles = buildAssets(resolvedManualDir, errors)
  const fileSet = new Set(assetFiles.keys())
  for (const page of uniqueOrdered) {
    if (fileSet.has(page.outputPath)) {
      errors.push(`page "${page.slug}" output collides with copied asset "${page.outputPath}"`)
    }
  }
  if (errors.length > 0) throw new ManualValidationError(errors)

  for (const page of uniqueOrdered) {
    rewriteReferences({
      page,
      pageMap,
      fileSet,
      config,
      errors,
      label: page.label,
    })
  }
  if (errors.length > 0) throw new ManualValidationError(errors)

  const searchIndex = {
    version: 1,
    pages: uniqueOrdered.map((page) => ({
      title: page.meta.title,
      section: page.section?.title ?? 'Home',
      sectionId: page.section?.id ?? 'home',
      url: page.slug === '' ? './' : `${page.slug}/`,
      description: page.meta.description,
      headings: page.headings,
      text: page.text,
    })),
  }

  const files = new Map(assetFiles)
  for (const page of uniqueOrdered) {
    const html = renderDocument({ page, orderedPages, pageMap, config })
    files.set(page.outputPath, Buffer.from(html, 'utf8'))
  }
  const searchPath = 'assets/search-index.json'
  if (files.has(searchPath)) {
    throw new ManualValidationError([`generated search index collides with manual asset "${searchPath}"`])
  }
  files.set(
    searchPath,
    Buffer.from(`${JSON.stringify(searchIndex, null, 2)}\n`, 'utf8'),
  )

  const fileKeys = [...files.keys()].sort()
  return {
    manualDir: resolvedManualDir,
    config,
    pages: uniqueOrdered,
    pageMap,
    searchIndex,
    files,
    fileKeys,
  }
}

function renderSidebar({ page, orderedPages, pageMap, config }) {
  const rootPrefix = rootPrefixFor(page.outputPath)
  const homeHref = rootPrefix || './'
  const sectionItems = []
  for (const section of config.sections) {
    const landing = pageMap.get(section.slug)
    if (landing === undefined) continue
    const isCurrentLanding = page === landing
    const inSection =
      page.section?.id === section.id && page.kind === 'page'
    const landingCurrent = isCurrentLanding
      ? ' aria-current="page"'
      : inSection
        ? ' aria-current="true"'
        : ''
    const children = orderedPages.filter(
      (candidate) =>
        candidate.kind === 'page' &&
        candidate.meta.section === section.id &&
        candidate !== landing,
    )
    const childHtml =
      children.length === 0
        ? ''
        : `\n        <ul class="manual-sidebar__pages">\n${children
            .map((child) => {
              const current = page === child ? ' aria-current="page"' : ''
              const label = child.meta.navTitle ?? child.meta.title
              return `          <li><a href="${rootPrefix}${child.slug}/"${current}>${escapeHtml(label)}</a></li>`
            })
            .join('\n')}\n        </ul>`
    sectionItems.push(
      `      <li><a href="${rootPrefix}${landing.slug}/"${landingCurrent}>${escapeHtml(
        landing.meta.navTitle ?? section.title,
      )}</a>${childHtml}</li>`,
    )
  }
  const tocHtml =
    page.toc.length === 0
      ? ''
      : `\n    <nav class="manual-toc" aria-label="On this page">\n      <p class="manual-sidebar__label">On this page</p>\n      <ul>\n${page.toc
          .map(
            (heading) =>
              `        <li><a href="#${escapeAttr(heading.id)}">${escapeHtml(heading.text)}</a></li>`,
          )
          .join('\n')}\n      </ul>\n    </nav>`
  return `<nav class="manual-sidebar" id="manual-sidebar" aria-label="Manual sections">
    <a class="manual-sidebar__home" href="${homeHref}"${
      page === pageMap.get('') ? ' aria-current="page"' : ''
    }>Manual home</a>
    <p class="manual-sidebar__label">Sections</p>
    <ul class="manual-sidebar__sections">
${sectionItems.join('\n')}
    </ul>${tocHtml}
  </nav>`
}

function renderBreadcrumb({ page, pageMap }) {
  const rootPrefix = rootPrefixFor(page.outputPath)
  const homeHref = rootPrefix || './'
  const home = pageMap.get('')
  const items = []
  if (page === home) {
    items.push('<li aria-current="page">Home</li>')
  } else {
    items.push(`<li><a href="${homeHref}">Home</a></li>`)
    if (page.kind === 'section') {
      items.push(`<li aria-current="page">${escapeHtml(page.meta.title)}</li>`)
    } else if (page.section !== null) {
      items.push(
        `<li><a href="${rootPrefix}${page.section.slug}/">${escapeHtml(
          page.section.title,
        )}</a></li>`,
      )
      items.push(`<li aria-current="page">${escapeHtml(page.meta.title)}</li>`)
    } else {
      items.push(`<li aria-current="page">${escapeHtml(page.meta.title)}</li>`)
    }
  }
  return `<nav class="manual-breadcrumb" id="manual-breadcrumb" aria-label="Breadcrumb"><ol>${items.join('')}</ol></nav>`
}

function renderPager({ page, orderedPages }) {
  const index = orderedPages.indexOf(page)
  const rootPrefix = rootPrefixFor(page.outputPath)
  const prev = index > 0 ? orderedPages[index - 1] : null
  const next =
    index >= 0 && index < orderedPages.length - 1
      ? orderedPages[index + 1]
      : null
  if (prev === null && next === null) return ''
  const linkFor = (target, direction) => {
    const href =
      target.slug === '' ? rootPrefix || './' : `${rootPrefix}${target.slug}/`
    const label = target.meta.navTitle ?? target.meta.title
    return `<a class="manual-pager__link manual-pager__link--${direction}" href="${href}" rel="${direction}"><span class="manual-pager__dir">${direction === 'prev' ? 'Previous' : 'Next'}</span><span class="manual-pager__title">${escapeHtml(label)}</span></a>`
  }
  return `<nav class="manual-pager" id="manual-pager" aria-label="Manual pages">
${prev === null ? '' : `  ${linkFor(prev, 'prev')}`}
${next === null ? '' : `  ${linkFor(next, 'next')}`}
</nav>`
}

function renderFooter({ page, config }) {
  const rootPrefix = rootPrefixFor(page.outputPath)
  const homeHref = rootPrefix || './'
  const repo = config.site.repoUrl
  const pages = config.site.pagesUrl
  const externalLinks = []
  if (typeof repo === 'string' && repo !== '') {
    externalLinks.push(`<a href="${escapeAttr(repo)}">Source repository</a>`)
  }
  if (typeof pages === 'string' && pages !== '') {
    externalLinks.push(`<a href="${escapeAttr(pages)}">Published manual</a>`)
  }
  return `<footer class="manual-footer" id="manual-footer">
  <p>Lowpoly Modler manual · <a href="${homeHref}">Manual home</a> · <a href="${rootPrefix}${escapeAttr(config.site.appHref)}">Open the web app</a></p>
  <nav aria-label="Project links">${externalLinks.join(' ')}</nav>
</footer>`
}

function renderDocument({ page, orderedPages, pageMap, config }) {
  const rootPrefix = rootPrefixFor(page.outputPath)
  const homeHref = rootPrefix || './'
  const site = config.site
  const sidebar = renderSidebar({ page, orderedPages, pageMap, config })
  const breadcrumb = renderBreadcrumb({ page, pageMap })
  const pager = renderPager({ page, orderedPages })
  const footer = renderFooter({ page, config })
  const canonical =
    typeof site.pagesUrl === 'string' && site.pagesUrl !== ''
      ? `\n  <link rel="canonical" href="${escapeAttr(
          `${site.pagesUrl}${page.slug === '' ? '' : `${page.slug}/`}`,
        )}">`
      : ''
  return `<!doctype html>
<html lang="en" data-manual-base="${escapeAttr(rootPrefix)}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(page.documentTitle)}</title>
  <meta name="description" content="${escapeAttr(page.meta.description)}">
  <meta name="theme-color" content="#151c28">${canonical}
  <link rel="icon" type="image/svg+xml" href="${rootPrefix}favicon.svg">
  <link rel="stylesheet" href="${rootPrefix}assets/manual.css">
  <script src="${rootPrefix}assets/manual.js" defer></script>
</head>
<body class="manual-site">
  <a class="skip-link" id="manual-skip" href="#manual-main">Skip to main content</a>
  <header class="manual-header" id="manual-header">
    <div class="manual-header__inner">
      <a class="manual-brand" href="${homeHref}">
        <span class="manual-brand__mark" aria-hidden="true"></span>
        <span>Lowpoly Modler</span>
        <span class="manual-brand__sub">Manual</span>
      </a>
      <button class="manual-nav-toggle" id="manual-nav-toggle" type="button" aria-controls="manual-sidebar" aria-expanded="false" hidden>Menu</button>
      <form class="manual-search" role="search" action="${homeHref}" method="get">
        <label class="visually-hidden" for="manual-search-input">Search the manual</label>
        <input id="manual-search-input" name="q" type="search" placeholder="Search the manual" autocomplete="off" spellcheck="false" aria-controls="manual-search-results">
        <span id="manual-search-status" class="visually-hidden" role="status" aria-live="polite"></span>
        <div id="manual-search-results" class="manual-search-results" hidden></div>
      </form>
      <a class="manual-header__cta" href="${rootPrefix}${escapeAttr(site.appHref)}">Open web app</a>
    </div>
  </header>
  <div class="manual-layout">
    ${sidebar}
    <div class="manual-content-column">
      ${breadcrumb}
      <main class="manual-main" id="manual-main" tabindex="-1">
${page.content}
      </main>
      ${pager}
      ${footer}
    </div>
  </div>
</body>
</html>
`
}

function removeEmptyParents(startDir, filePath, stopDir) {
  let current = path.dirname(filePath)
  while (current !== stopDir && current.startsWith(`${stopDir}${path.sep}`)) {
    try {
      if (readdirSync(current).length === 0) rmSync(current, { recursive: true, force: true })
      else break
    } catch {
      break
    }
    current = path.dirname(current)
  }
}

export function buildManual({
  manualDir = DEFAULT_MANUAL_DIR,
  outDir = DEFAULT_OUT_DIR,
  write = true,
} = {}) {
  const plan = planManual({ manualDir })
  const resolvedOutDir = path.resolve(outDir)
  if (!write) {
    return { ...plan, outDir: resolvedOutDir, manifestPath: null }
  }
  mkdirSync(resolvedOutDir, { recursive: true })

  const manifestPath = path.join(resolvedOutDir, MANIFEST_NAME)
  const nextFiles = [...plan.fileKeys]
  const nextSet = new Set(nextFiles)
  if (existsSync(manifestPath)) {
    try {
      const previous = JSON.parse(readFileSync(manifestPath, 'utf8'))
      const previousFiles = Array.isArray(previous?.files) ? previous.files : []
      for (const rel of previousFiles) {
        if (typeof rel !== 'string' || nextSet.has(rel)) continue
        const target = path.resolve(resolvedOutDir, rel)
        if (
          target === resolvedOutDir ||
          !target.startsWith(`${resolvedOutDir}${path.sep}`)
        ) {
          continue
        }
        if (existsSync(target) && statSync(target).isFile()) {
          rmSync(target, { force: true })
          removeEmptyParents(resolvedOutDir, target, resolvedOutDir)
        }
      }
    } catch {
      // Ignore a malformed manifest; it is rewritten below.
    }
  }

  for (const rel of nextFiles) {
    const target = path.join(resolvedOutDir, ...rel.split('/'))
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, plan.files.get(rel))
  }
  writeFileSync(
    manifestPath,
    `${JSON.stringify({ version: 1, files: nextFiles }, null, 2)}\n`,
  )

  return {
    ...plan,
    outDir: resolvedOutDir,
    manifestPath,
    writtenFiles: nextFiles,
  }
}

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.wasm': 'application/wasm',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.webp': 'image/webp',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.lowpoly': 'application/octet-stream',
  '.zip': 'application/zip',
  '.txt': 'text/plain; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json',
}

export function createPagesPreviewServer({
  distDir = DEFAULT_OUT_DIR,
  basePath = PAGE_BASE,
  requestLog = [],
} = {}) {
  const normalizedBase = basePath.endsWith('/') ? basePath : `${basePath}/`
  const baseNoSlash = normalizedBase.slice(0, -1)
  const resolvedDist = path.resolve(distDir)

  const sendFile = (req, res, filePath, status = 200) => {
    const ext = path.extname(filePath).toLowerCase()
    const headers = {
      'content-type': MIME_TYPES[ext] ?? 'application/octet-stream',
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
    }
    let stat
    try {
      stat = statSync(filePath)
    } catch {
      return false
    }
    if (!stat.isFile()) return false
    headers['content-length'] = String(stat.size)
    res.writeHead(status, headers)
    if (req.method === 'HEAD') res.end()
    else res.end(readFileSync(filePath))
    return true
  }

  const server = createHttpServer((req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end('Method not allowed')
      requestLog.push({ path: req.url ?? '', status: 405, method: req.method })
      return
    }
    let pathname
    try {
      pathname = decodeURIComponent(new URL(req.url ?? '/', 'http://preview').pathname)
    } catch {
      res.writeHead(400)
      res.end('Bad request')
      requestLog.push({ path: req.url ?? '', status: 400, method: req.method })
      return
    }
    if (pathname === '/' || pathname === baseNoSlash) {
      res.writeHead(302, { location: normalizedBase })
      res.end()
      requestLog.push({ path: pathname, status: 302, method: req.method })
      return
    }
    if (pathname === '/favicon.ico') {
      // Browsers probe the origin root for a favicon outside the project
      // Pages path; answer no-content instead of a noisy local 404.
      res.writeHead(204)
      res.end()
      requestLog.push({ path: pathname, status: 204, method: req.method })
      return
    }
    if (!pathname.startsWith(normalizedBase)) {
      res.writeHead(404)
      res.end('Not found')
      requestLog.push({ path: pathname, status: 404, method: req.method })
      return
    }
    const relative = pathname.slice(normalizedBase.length)
    const decoded = relative.split('/').map((segment) => {
      try {
        return decodeURIComponent(segment)
      } catch {
        return segment
      }
    })
    if (decoded.some((segment) => segment === '..')) {
      res.writeHead(404)
      res.end('Not found')
      requestLog.push({ path: pathname, status: 404, method: req.method })
      return
    }
    let target = path.resolve(resolvedDist, ...decoded)
    if (target !== resolvedDist && !target.startsWith(`${resolvedDist}${path.sep}`)) {
      res.writeHead(404)
      res.end('Not found')
      requestLog.push({ path: pathname, status: 404, method: req.method })
      return
    }
    if (existsSync(target) && statSync(target).isDirectory()) {
      target = path.join(target, 'index.html')
    } else if (relative.endsWith('/') || relative === '') {
      target = path.join(target, 'index.html')
    }
    if (sendFile(req, res, target)) {
      requestLog.push({ path: pathname, status: 200, method: req.method })
      return
    }
    // Directory URLs without trailing slash (e.g. /lowpoly-modler/app) are
    // treated as a miss so tests catch incorrect relative links.
    res.writeHead(404)
    res.end('Not found')
    requestLog.push({ path: pathname, status: 404, method: req.method })
  })

  return {
    server,
    requests: requestLog,
    listen(port = 0, host = '127.0.0.1') {
      return new Promise((resolve, reject) => {
        const onError = (error) => reject(error)
        server.once('error', onError)
        server.listen(port, host, () => {
          server.off('error', onError)
          const address = server.address()
          const actualPort = typeof address === 'object' && address !== null ? address.port : port
          resolve({ port: actualPort, url: `http://${host}:${actualPort}${normalizedBase}` })
        })
      })
    },
    close() {
      return new Promise((resolve) => server.close(() => resolve()))
    },
  }
}

function parseArgs(argv) {
  const options = {
    check: false,
    serve: false,
    manualDir: DEFAULT_MANUAL_DIR,
    outDir: DEFAULT_OUT_DIR,
    port: 4173,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === '--check') {
      options.check = true
    } else if (arg === '--serve' || arg === '--preview') {
      options.serve = true
    } else if (arg === '--out' || arg === '--out-dir') {
      options.outDir = path.resolve(argv[index + 1] ?? '')
      index += 1
    } else if (arg.startsWith('--out=')) {
      options.outDir = path.resolve(arg.slice('--out='.length))
    } else if (arg === '--manual' || arg === '--manual-dir') {
      options.manualDir = path.resolve(argv[index + 1] ?? '')
      index += 1
    } else if (arg.startsWith('--manual=')) {
      options.manualDir = path.resolve(arg.slice('--manual='.length))
    } else if (arg === '--port') {
      options.port = Number(argv[index + 1] ?? options.port)
      index += 1
    } else if (arg.startsWith('--port=')) {
      options.port = Number(arg.slice('--port='.length))
    } else if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node scripts/build-manual.mjs [--check] [--serve] [--port <n>] [--out <dir>] [--manual <dir>]',
      )
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${arg}`)
    }
  }
  return options
}

async function runCli() {
  const options = parseArgs(process.argv.slice(2))
  if (options.check) {
    const result = buildManual({
      manualDir: options.manualDir,
      outDir: options.outDir,
      write: false,
    })
    console.log(
      `manual:check ok — ${result.pages.length} pages, ${result.fileKeys.length} output files, ${result.searchIndex.pages.length} search entries`,
    )
    return
  }
  const result = buildManual({
    manualDir: options.manualDir,
    outDir: options.outDir,
  })
  console.log(
    `manual build ok — ${result.pages.length} pages, ${result.fileKeys.length} files -> ${path.relative(process.cwd(), result.outDir) || '.'}`,
  )
  if (options.serve) {
    const preview = createPagesPreviewServer({
      distDir: result.outDir,
      basePath: PAGE_BASE,
    })
    const address = await preview.listen(Number(options.port))
    console.log(`Pages-equivalent preview: ${address.url}`)
    console.log('Press Ctrl+C to stop.')
    await new Promise(() => {})
  }
}

if (process.argv[1] !== undefined && pathToFileURL(path.resolve(process.argv[1])).href === pathToFileURL(THIS_FILE).href) {
  runCli().catch((error) => {
    if (error instanceof ManualValidationError) {
      console.error(error.message)
    } else {
      console.error(error instanceof Error ? error.stack ?? error.message : String(error))
    }
    process.exitCode = 1
  })
}
