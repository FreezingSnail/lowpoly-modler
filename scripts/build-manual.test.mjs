/**
 * Permanent tests for the zero-dependency static manual generator.
 * Fixtures are written under a project-local temporary directory (never
 * /tmp) and removed after each test.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildManual,
  createPagesPreviewServer,
  ManualValidationError,
  planManual,
} from './build-manual.mjs'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const ROOT = path.resolve(HERE, '..')
const tempDirs = []

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix = '.manual-test-') {
  const dir = mkdtempSync(path.join(ROOT, prefix))
  tempDirs.push(dir)
  return dir
}

const VALID_HOME = `<!--
title: Test Manual
description: A small fixture manual used to test generation.
section: home
-->
<h1>Test Manual home</h1>
<p>Read the <a href="start/">start section</a> or <a href="app/" data-manual-app-cta>open the app</a>.</p>
<h2>Home heading</h2>
<p>Some searchable wording about widgets.</p>`

function makeFixture({
  home = VALID_HOME,
  pages = {},
  sections = [
    {
      id: 'start',
      slug: 'start',
      title: 'Start',
      summary: 'Start section summary.',
      topics: ['First topic', 'Second topic'],
    },
  ],
  extraConfig = {},
  shellAssets = true,
} = {}) {
  const manualDir = makeTempDir()
  writeFileSync(
    path.join(manualDir, 'manual.config.json'),
    JSON.stringify(
      {
        site: {
          title: 'Test Manual',
          description: 'Fixture manual.',
          appHref: 'app/',
          repoUrl: 'https://example.test/repo',
          pagesUrl: 'https://example.test/manual/',
        },
        sections,
        ...extraConfig,
      },
      null,
      2,
    ),
  )
  const pagesDir = path.join(manualDir, 'pages')
  mkdirSync(pagesDir, { recursive: true })
  if (home !== null) writeFileSync(path.join(pagesDir, 'index.html'), home)
  for (const [rel, content] of Object.entries(pages)) {
    const full = path.join(pagesDir, rel)
    mkdirSync(path.dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  if (shellAssets) {
    mkdirSync(path.join(manualDir, 'assets'), { recursive: true })
    writeFileSync(path.join(manualDir, 'assets/manual.css'), 'body { color: #111; }\n')
    writeFileSync(path.join(manualDir, 'assets/manual.js'), 'void 0\n')
  }
  return manualDir
}

function snapshotDir(dir) {
  const files = {}
  const visit = (current, prefix) => {
    for (const entry of readdirSync(current, { withFileTypes: true }).sort((a, b) =>
      a.name < b.name ? -1 : a.name > b.name ? 1 : 0,
    )) {
      const full = path.join(current, entry.name)
      const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
      if (entry.isDirectory()) visit(full, rel)
      else files[rel] = readFileSync(full)
    }
  }
  visit(dir, '')
  return files
}

describe('manual generator: valid build', () => {
  it('builds shared shell, section landing, authored page, assets and app CTA', () => {
    const manualDir = makeFixture({
      pages: {
        'start/guide.html': `<!--
title: Start guide
description: A guide inside the start section.
section: start
order: 5
-->
<h1>Start guide</h1>
<p>Useful guidance about sprockets.</p>
<h2>Guide steps</h2>
<p>Step details for the search index.</p>`,
      },
    })
    const outDir = makeTempDir()
    // Existing editor output under dist/app/ must survive a manual build.
    mkdirSync(path.join(outDir, 'app'), { recursive: true })
    writeFileSync(path.join(outDir, 'app/index.html'), '<!doctype html><p>app</p>')

    const result = buildManual({ manualDir, outDir })
    expect(result.pages.map((page) => page.slug)).toEqual(['', 'start', 'start/guide'])

    const home = readFileSync(path.join(outDir, 'index.html'), 'utf8')
    expect(home).toContain('href="app/"')
    expect(home).toContain('data-manual-app-cta')
    expect(home).toContain('href="start/"')
    expect(home).toContain('id="manual-sidebar"')
    expect(home).toContain('id="manual-pager"')
    expect(home).toContain('id="manual-footer"')
    expect(home).toContain('href="assets/manual.css"')

    const section = readFileSync(path.join(outDir, 'start/index.html'), 'utf8')
    expect(section).toContain('What this section covers')
    expect(section).toContain('href="../start/guide/"')
    expect(section).toContain('../assets/manual.css')
    expect(section).toContain('href="../app/"')

    const guide = readFileSync(path.join(outDir, 'start/guide/index.html'), 'utf8')
    expect(guide).toContain('../../assets/manual.css')
    expect(guide).toContain('href="../../app/"')
    expect(guide).toContain('id="guide-steps"')
    expect(guide).toContain('aria-label="On this page"')
    expect(guide).toContain('rel="prev"')
    expect(guide).toContain('href="../../start/"')

    expect(readFileSync(path.join(outDir, 'assets/manual.css'), 'utf8')).toBe(
      'body { color: #111; }\n',
    )
    expect(readFileSync(path.join(outDir, 'app/index.html'), 'utf8')).toBe(
      '<!doctype html><p>app</p>',
    )
    expect(existsSync(path.join(outDir, '.manual-build-manifest.json'))).toBe(true)
  })

  it('copies manual/static files and resolves them as internal assets', () => {
    const manualDir = makeFixture({
      home: VALID_HOME.replace(
        '</p>',
        '</p><p><a href="files/sample.txt">Sample file</a></p>',
      ),
    })
    mkdirSync(path.join(manualDir, 'static/files'), { recursive: true })
    writeFileSync(path.join(manualDir, 'static/files/sample.txt'), 'hello\n')
    const outDir = makeTempDir()
    buildManual({ manualDir, outDir })
    expect(readFileSync(path.join(outDir, 'files/sample.txt'), 'utf8')).toBe('hello\n')
    expect(readFileSync(path.join(outDir, 'index.html'), 'utf8')).toContain(
      'href="files/sample.txt"',
    )
  })
})

describe('manual generator: strict validation', () => {
  function expectValidationError(manualDir, pattern) {
    let thrown = null
    try {
      planManual({ manualDir })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ManualValidationError)
    expect(thrown.message).toMatch(pattern)
  }

  it('rejects broken internal links', () => {
    const manualDir = makeFixture({
      home: VALID_HOME.replace('start/', 'missing-page/'),
    })
    expectValidationError(manualDir, /broken internal link "missing-page\/"/u)
  })

  it('rejects broken same-page and cross-page anchors', () => {
    const local = makeFixture({
      home: VALID_HOME.replace('</p>', '</p><p><a href="#no-such-id">Nope</a></p>'),
    })
    expectValidationError(local, /broken same-page anchor "#no-such-id"/u)

    const cross = makeFixture({
      home: VALID_HOME.replace('start/', 'start/#no-such-heading'),
    })
    expectValidationError(cross, /broken anchor "#no-such-heading" on page "start"/u)
  })

  it('rejects broken assets and missing image alt text', () => {
    const missingAsset = makeFixture({
      home: VALID_HOME.replace(
        '</p>',
        '</p><img src="assets/missing.png" alt="Missing image">',
      ),
    })
    expectValidationError(missingAsset, /broken asset "assets\/missing\.png"/u)

    const missingAlt = makeFixture({
      home: VALID_HOME.replace(
        '</p>',
        '</p><img src="assets/manual.css" alt="">',
      ),
    })
    // manual.css exists as a copied asset; the empty alt must still fail.
    expectValidationError(missingAlt, /missing non-empty alt text/u)
  })

  it('rejects missing metadata, missing H1 and duplicate ids', () => {
    const missingMetadata = makeFixture({
      home: `<!--
description: Missing title.
section: home
-->
<h1>Home</h1>`,
    })
    expectValidationError(missingMetadata, /metadata "title" is required/u)

    const missingH1 = makeFixture({
      home: `<!--
title: Test Manual
description: Missing heading.
section: home
-->
<p>No heading here.</p>`,
    })
    expectValidationError(missingH1, /missing <h1>/u)

    const duplicateIds = makeFixture({
      home: VALID_HOME.replace(
        '<h2>Home heading</h2>',
        '<h2 id="same">Home heading</h2><p id="same">Duplicate</p>',
      ),
    })
    expectValidationError(duplicateIds, /duplicate id "same"/u)
  })
})

describe('manual generator: deterministic search index and output', () => {
  it('emits the same bytes and file list for repeated builds', () => {
    const manualDir = makeFixture({
      pages: {
        'start/guide.html': `<!--
title: Start guide
description: A guide inside the start section.
section: start
-->
<h1>Start guide</h1>
<h2>Sprocket steps</h2>
<p>Details.</p>`,
      },
      extraConfig: {},
    })
    const outA = makeTempDir()
    const outB = makeTempDir()
    const first = buildManual({ manualDir, outDir: outA })
    const second = buildManual({ manualDir, outDir: outB })
    expect(first.fileKeys).toEqual(second.fileKeys)
    expect(snapshotDir(outA)).toEqual(snapshotDir(outB))

    // Rebuilding into the same directory is stable too.
    const before = snapshotDir(outA)
    buildManual({ manualDir, outDir: outA })
    expect(snapshotDir(outA)).toEqual(before)
  })

  it('emits a deterministic search index with pages, sections and headings', () => {
    const manualDir = makeFixture({
      pages: {
        'start/guide.html': `<!--
title: Start guide
description: A guide inside the start section.
section: start
order: 7
-->
<h1>Start guide</h1>
<h2>Guide steps</h2>
<p>Details about sprockets and widgets.</p>`,
      },
    })
    const plan = planManual({ manualDir })
    const index = JSON.parse(
      plan.files.get('assets/search-index.json').toString('utf8'),
    )
    expect(index.version).toBe(1)
    expect(index.pages.map((page) => page.title)).toEqual([
      'Test Manual',
      'Start',
      'Start guide',
    ])
    expect(index.pages.map((page) => page.url)).toEqual(['./', 'start/', 'start/guide/'])
    expect(index.pages[2]).toMatchObject({
      title: 'Start guide',
      section: 'Start',
      sectionId: 'start',
      url: 'start/guide/',
      description: 'A guide inside the start section.',
    })
    expect(index.pages[2].headings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: 'guide-steps', text: 'Guide steps', level: 2 }),
      ]),
    )
    expect(index.pages[2].text).toMatch(/sprockets and widgets/u)
    expect(index.pages[1].sectionId).toBe('start')
  })
})

describe('Pages-equivalent preview server', () => {
  it('serves the manual root and /app/ under /lowpoly-modler/', async () => {
    const manualDir = makeFixture()
    const outDir = makeTempDir()
    mkdirSync(path.join(outDir, 'app'), { recursive: true })
    writeFileSync(
      path.join(outDir, 'app/index.html'),
      '<!doctype html><html><body>editor shell</body></html>',
    )
    buildManual({ manualDir, outDir })
    const preview = createPagesPreviewServer({ distDir: outDir })
    const { url } = await preview.listen(0)
    try {
      const home = await fetch(url)
      expect(home.status).toBe(200)
      expect(home.headers.get('content-type')).toContain('text/html')
      expect(await home.text()).toContain('Test Manual home')

      const section = await fetch(`${url}start/`)
      expect(section.status).toBe(200)
      expect(await section.text()).toContain('What this section covers')

      const app = await fetch(`${url}app/`)
      expect(app.status).toBe(200)
      expect(await app.text()).toContain('editor shell')

      const redirect = await fetch(url.replace('/lowpoly-modler/', '/'), {
        redirect: 'manual',
      })
      expect(redirect.status).toBe(302)
      expect(redirect.headers.get('location')).toBe('/lowpoly-modler/')

      const missing = await fetch(`${url}does-not-exist/`)
      expect(missing.status).toBe(404)
    } finally {
      await preview.close()
    }
  })
})
