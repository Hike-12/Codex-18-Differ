import type { DiffRow } from './diff.ts'
import { indexRows, locateMatch, lowerBound } from './search.ts'

export type Match = ReturnType<typeof locateMatch>
type Source = { worker: Worker; generation: number; cached: () => number[] } | { rows: DiffRow[]; mask: boolean }

interface FindControls {
  field: HTMLInputElement
  shortcut: HTMLElement
  count: HTMLElement
  matchCase: HTMLButtonElement
  previous: HTMLButtonElement
  next: HTMLButtonElement
  clear: HTMLButtonElement
  reveal: (match: Match | undefined, moveTo?: number) => void
}

export function diffFind({ field, shortcut, count, matchCase, previous, next, clear, reveal }: FindControls) {
  let source: Source | undefined
  let local: ReturnType<typeof indexRows> | undefined
  let starts: Uint32Array | undefined
  let offsets = new Uint32Array()
  let current = 0
  let request = 0
  let inFlight = false
  let feedback: number | undefined
  let sensitive = false
  const bar = field.parentElement!

  if (/Mac|iPhone|iPad/.test(navigator.platform)) shortcut.textContent = '⌘ F'

  function updateCount(waiting = false) {
    window.clearTimeout(feedback)
    const total = offsets.length
    const empty = !field.value
    shortcut.hidden = !empty
    clear.hidden = empty
    previous.disabled = next.disabled = !total
    count.classList.toggle('no-matches', !empty && !total && !waiting)
    if (empty) count.textContent = ''
    else if (waiting) {
      // Avoid flashing a busy label between keystrokes for quick scans.
      feedback = window.setTimeout(() => { count.textContent = 'Searching…' }, 120)
    } else count.textContent = total ? (current + 1) + ' / ' + total : 'No matches'
  }

  function showCurrent(moveTo?: number) {
    updateCount()
    reveal(starts && offsets.length ? locateMatch(starts, offsets[current]) : undefined, moveTo)
  }

  function receive(id: number, hits: Uint32Array<ArrayBuffer>) {
    inFlight = false
    if (id !== request) {
      if (field.value) sendQuery()
      return
    }
    offsets = hits
    current = 0
    showCurrent()
  }

  // During fast typing only one scan runs at a time. Skip superseded queries.
  function sendQuery() {
    if (!source || !('worker' in source) || inFlight) return
    inFlight = Boolean(field.value)
    source.worker.postMessage({ kind: 'search', generation: source.generation, id: request,
      query: field.value, matchCase: sensitive, cached: source.cached() })
  }

  function search() {
    const id = ++request
    const query = field.value
    offsets = new Uint32Array()
    if (!query) {
      showCurrent()
    } else if (!source) {
      updateCount(true)
    } else if ('worker' in source) {
      updateCount(true)
      sendQuery()
    } else {
      local ??= indexRows(source.rows, source.mask)
      starts = local.starts
      receive(id, local.find(query, sensitive))
    }
  }

  function warm() {
    if (!starts && !field.value) sendQuery()
  }

  function step(delta: number) {
    if (!offsets.length) return
    current = (current + delta + offsets.length) % offsets.length
    showCurrent(current)
  }

  function clearSearch() {
    field.value = ''
    search()
    field.focus({ preventScroll: true })
  }

  field.addEventListener('focus', warm)
  field.addEventListener('pointerenter', warm)
  field.addEventListener('input', search)
  bar.addEventListener('click', event => {
    if (event.target instanceof Element && !event.target.closest('button')) field.focus()
  })
  clear.addEventListener('click', clearSearch)
  previous.addEventListener('click', () => step(-1))
  next.addEventListener('click', () => step(1))
  matchCase.addEventListener('click', () => {
    sensitive = !sensitive
    matchCase.setAttribute('aria-pressed', String(sensitive))
    field.focus({ preventScroll: true })
    search()
  })

  document.addEventListener('keydown', event => {
    if (event.defaultPrevented || event.isComposing || event.altKey) return
    const target = event.target
    const command = event.ctrlKey || event.metaKey
    if (command && !event.shiftKey && event.key.toLowerCase() === 'f') {
      if (target instanceof Element && target.closest('.editor-body')) return
      event.preventDefault()
      field.focus()
      field.select()
    } else if (target instanceof Element && target.closest('#diff')) {
      if (event.key === 'Escape' && field.value) {
        event.preventDefault()
        clearSearch()
      } else if ((target === field && event.key === 'Enter') ||
        (field.value && (event.key === 'F3' || (command && event.key.toLowerCase() === 'g')))) {
        event.preventDefault()
        step(event.shiftKey ? -1 : 1)
      }
    }
  })

  return {
    reset(clearQuery = false) {
      request++
      inFlight = false
      source = undefined
      local = undefined
      starts = undefined
      offsets = new Uint32Array()
      if (clearQuery) field.value = ''
      updateCount(true)
    },
    attach(nextSource: Source) {
      source = nextSource
      if (field.value) search()
      else if (document.activeElement === field) warm()
    },
    revealCurrent() {
      if (offsets.length) showCurrent()
    },
    setStarts(value: Uint32Array) { starts = value },
    receive,
    line(row: number, side: Match['side'], firstColumn: number) {
      if (!starts || !offsets.length) return
      const cell = 2 * row + Number(side === 'after')
      const start = starts[cell]
      let first = lowerBound(offsets, start)
      if (first === offsets.length || offsets[first] >= starts[cell + 1]) return
      let end = lowerBound(offsets, starts[cell + 1])
      // Large single-line values can contain millions of hits. Keep the
      // highlights around the horizontal viewport or navigation target.
      const dense = end - first > 384
      if (dense) {
        first = Math.max(first, lowerBound(offsets, start + firstColumn) - 128)
        end = Math.min(end, first + 384)
      }
      return { start, first, end, offsets, current, dense, length: field.value.length }
    },
  }
}
