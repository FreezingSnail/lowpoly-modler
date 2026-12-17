/*
 * Lowpoly Modler manual — progressive navigation and search enhancement.
 * Every page and link remains readable and usable without this script.
 */
(() => {
  'use strict'

  const root = document.documentElement
  // Progressive enhancement hook: the compact/mobile sidebar behavior only
  // applies when JavaScript is running; without it every nav link stays shown.
  root.classList.add('manual-js')
  const searchInput = document.getElementById('manual-search-input')
  const searchResults = document.getElementById('manual-search-results')
  const searchForm = searchInput === null
    ? null
    : searchInput.closest('form')
  const searchStatus = document.getElementById('manual-search-status')
  const indexBase = root.getAttribute('data-manual-base') || ''

  const setStatus = (message) => {
    if (searchStatus !== null) {
      searchStatus.textContent = message
    }
  }

  /* ------------------------------------------------------------ nav toggle */

  const navToggle = document.getElementById('manual-nav-toggle')
  if (navToggle !== null) {
    navToggle.hidden = false
    navToggle.addEventListener('click', () => {
      const open = root.classList.toggle('manual-nav-open')
      navToggle.setAttribute('aria-expanded', open ? 'true' : 'false')
      navToggle.textContent = open ? 'Close' : 'Menu'
    })
  }

  /* --------------------------------------------------------------- search */

  if (searchInput !== null && searchResults !== null && searchForm !== null) {
    let pagesPromise = null
    let activeIndex = -1

    const loadIndex = () => {
      if (pagesPromise === null) {
        pagesPromise = fetch(`${indexBase}assets/search-index.json`)
          .then((response) => {
            if (!response.ok) {
              throw new Error(`Search index request failed: ${response.status}`)
            }
            return response.json()
          })
          .then((payload) => (Array.isArray(payload?.pages) ? payload.pages : []))
          .catch(() => {
            pagesPromise = null
            return null
          })
      }
      return pagesPromise
    }

    const normalize = (value) => value.toLowerCase().replace(/\s+/g, ' ').trim()

    const scorePage = (page, tokens) => {
      const title = normalize(page.title || '')
      const section = normalize(page.section || '')
      const description = normalize(page.description || '')
      const headings = Array.isArray(page.headings)
        ? page.headings.map((heading) => normalize(heading.text || ''))
        : []
      const text = normalize(page.text || '')
      const haystack = [title, section, description, ...headings, text].join(' ')
      let score = 0
      for (const token of tokens) {
        if (!haystack.includes(token)) {
          return -1
        }
        if (title.startsWith(token)) score += 12
        else if (title.includes(token)) score += 8
        if (headings.some((heading) => heading.includes(token))) score += 4
        if (description.includes(token)) score += 2
        if (text.includes(token)) score += 1
      }
      return score
    }

    const closeResults = () => {
      searchResults.hidden = true
      searchResults.replaceChildren()
      activeIndex = -1
    }

    const focusResult = (index) => {
      const links = [...searchResults.querySelectorAll('a')]
      if (links.length === 0) return
      activeIndex = (index + links.length) % links.length
      links[activeIndex].focus()
    }

    const renderResults = (pages, tokens) => {
      searchResults.replaceChildren()
      activeIndex = -1
      if (tokens.length === 0) {
        closeResults()
        setStatus('')
        return
      }
      const matches = pages
        .map((page) => ({ page, score: scorePage(page, tokens) }))
        .filter((entry) => entry.score >= 0)
        .sort((a, b) => b.score - a.score || a.page.title.localeCompare(b.page.title))
        .slice(0, 8)
      if (matches.length === 0) {
        const empty = document.createElement('p')
        empty.className = 'result-empty'
        empty.textContent = `No manual pages match “${searchInput.value.trim()}”.`
        searchResults.appendChild(empty)
        searchResults.hidden = false
        setStatus('No results')
        return
      }
      const list = document.createElement('ul')
      for (const { page } of matches) {
        const item = document.createElement('li')
        const link = document.createElement('a')
        link.href = `${indexBase}${page.url}`
        const title = document.createElement('span')
        title.className = 'result-title'
        title.textContent = page.title
        const meta = document.createElement('span')
        meta.className = 'result-meta'
        meta.textContent = page.section
          ? `${page.section} — ${page.description || ''}`
          : page.description || ''
        link.append(title, meta)
        item.appendChild(link)
        list.appendChild(item)
      }
      searchResults.appendChild(list)
      searchResults.hidden = false
      setStatus(`${matches.length} result${matches.length === 1 ? '' : 's'}`)
    }

    const update = () => {
      const query = searchInput.value
      const tokens = normalize(query).split(' ').filter(Boolean)
      if (tokens.length === 0) {
        closeResults()
        setStatus('')
        return Promise.resolve()
      }
      return loadIndex().then((pages) => {
        if (searchInput.value !== query) return
        if (pages === null) {
          searchResults.replaceChildren()
          const failure = document.createElement('p')
          failure.className = 'result-empty'
          failure.textContent = 'Search index is unavailable.'
          searchResults.appendChild(failure)
          searchResults.hidden = false
          setStatus('Search index unavailable')
          return
        }
        renderResults(pages, tokens)
      })
    }

    searchInput.addEventListener('input', () => {
      void update()
    })
    searchInput.addEventListener('focus', () => {
      void loadIndex()
      if (searchInput.value.trim() !== '') void update()
    })
    searchForm.addEventListener('submit', (event) => {
      event.preventDefault()
      void update().then(() => {
        const first = searchResults.querySelector('a')
        if (first !== null) first.focus()
      })
    })

    searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') {
        if (searchInput.value !== '') {
          searchInput.value = ''
          closeResults()
          setStatus('')
        }
        searchInput.blur()
        return
      }
      if (event.key === 'ArrowDown' && !searchResults.hidden) {
        const first = searchResults.querySelector('a')
        if (first !== null) {
          event.preventDefault()
          focusResult(0)
        }
      }
    })

    searchResults.addEventListener('keydown', (event) => {
      if (event.key === 'ArrowDown') {
        event.preventDefault()
        focusResult(activeIndex + 1)
      } else if (event.key === 'ArrowUp') {
        event.preventDefault()
        focusResult(activeIndex - 1)
      } else if (event.key === 'Escape') {
        event.preventDefault()
        closeResults()
        searchInput.focus()
      }
    })

    document.addEventListener('pointerdown', (event) => {
      if (!searchForm.contains(event.target)) closeResults()
    })

    document.addEventListener('keydown', (event) => {
      if (event.key !== '/' || event.metaKey || event.ctrlKey || event.altKey) return
      const target = event.target
      const tag = target instanceof Element ? target.tagName : ''
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target instanceof Element && target.isContentEditable)) {
        return
      }
      event.preventDefault()
      searchInput.focus()
    })
  }
})()
