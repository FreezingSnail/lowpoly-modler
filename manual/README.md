# Lowpoly Modler manual source

This directory is the source for the static manual published at
<https://freezingsnail.github.io/lowpoly-modler/>. The Vite web editor is built
separately into `dist/app/` and published at
<https://freezingsnail.github.io/lowpoly-modler/app/>.

The generator is `scripts/build-manual.mjs` and uses Node.js built-ins only.

## Commands

```sh
npm run manual:build    # build manual into dist/ (leaves dist/app/ alone)
npm run manual:check    # validate metadata, links, anchors, assets and alt text
npm run build:pages     # clean dist/, build app to dist/app/, then build manual
npm run manual:preview  # build and serve dist/ under /lowpoly-modler/
npm run test:manual-pages  # headless Chrome smoke for the built Pages layout
```

## Adding a page

Create an HTML fragment under `manual/pages/`. Start it with a metadata
comment, include exactly one `<h1>`, and use normal semantic HTML:

```html
<!--
title: Primitives and dimensions
description: Add primitives, size them, and understand local axes.
section: modeling
order: 10
-->
<h1>Primitives and dimensions</h1>
<p class="lede">Start every model with a solid primitive.</p>

<h2>Adding a primitive</h2>
<p>Use the Add button in the Parts sidebar…</p>
```

Required metadata keys:

| Key | Meaning |
| --- | --- |
| `title` | Page title; also used in navigation, `<title>`, prev/next and search |
| `description` | Short summary for `<meta name="description">` and search results |
| `section` | Section id from `manual/manual.config.json` (`modeling`, `paint-textures`, …) or `home` for the root page only |
| `order` (optional) | Number ordering pages inside a section; ties break by title |
| `slug` (optional) | Output URL slug override; defaults to the source path without `.html` (`modeling/primitives.html` → `modeling/primitives/`) |
| `navTitle` (optional) | Shorter label for the sidebar when different from `title` |

The shell, header, sidebar, breadcrumb, prev/next links, footer, search index
and section landings are generated. Sibling authoring work only adds page
files (or static downloads/assets) and does not touch generator internals.

A file at `manual/pages/<section-slug>/index.html` (or one with a matching
`slug`) replaces that section's generated landing page content. Its `section`
metadata must still match the section id.

## Links, anchors and assets

- Internal `href`/`src` values are **root-relative to the manual site**, without
  a leading slash: `href="getting-started/"`, `href="modeling/primitives/"`,
  `href="modeling/primitives/#adding-a-primitive"`, `href="assets/images/foo.png"`.
  The generator rewrites them to the correct relative path for each output page
  depth, so direct loads and reloads work under `/lowpoly-modler/`.
- Same-page anchors (`href="#adding-a-primitive"`) work too.
- External links (`https://`, `http://`, `mailto:`, `tel:`) pass through.
- The web editor lives at the reserved target `app/`. Use `href="app/"` from the
  home page (the generator emits the right `../app/` relative link elsewhere).
- Put styles, scripts, images and media under `manual/assets/`; they publish at
  `assets/…`. Put downloads or arbitrary static files under `manual/static/`;
  they publish at the site root (for example `manual/static/files/checkpoint.lowpoly`
  is linked as `files/checkpoint.lowpoly`).
- Every `<img>` must have a non-empty `alt` attribute. Internal images and
  links must resolve to a generated page or a copied asset/file.
- Headings `<h2>` and `<h3>` get deterministic ids when omitted (from their
  text); `<h2>` headings appear in the on-page table of contents. Explicit
  `id` attributes are respected and must be unique per page.

## Sections

`manual/manual.config.json` holds the site metadata and the ordered section
list. Sections without authored pages still get a real landing page from their
summary and topic list, and section landings automatically list authored
chapter pages.
