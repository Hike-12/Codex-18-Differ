import '@fontsource-variable/bricolage-grotesque/wght.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './style.css'
import { formatJson, type Change, type DiffRow } from './diff.ts'
import { prepareComparison, pageSize, copyText, type Page, type ListName, type WorkerResponse, type Comparison } from './comparison.ts'
import CompareWorker from './compare-worker.ts?worker&inline'
import { virtualList } from './virtual-list.ts'
import { payloadEditor } from './editor.ts'
import { parseInput, type Mode } from './parser.ts'
import { sample } from './sample.ts'
import { readWorkspace, saveWorkspace } from './workspace-storage.ts'

type Side = keyof typeof sample
const sides: Side[] = ['before', 'after']
const markers = { added: '+', removed: '−', modified: '~', same: '' }

function element(id: string): HTMLElement {
  const node = document.getElementById(id)
  if (!node) throw new Error('Missing element ' + id)
  return node
}

function input(id: string): HTMLInputElement {
  const node = element(id)
  if (!(node instanceof HTMLInputElement)) throw new Error('Missing input ' + id)
  return node
}

function button(id: string): HTMLButtonElement {
  const node = element(id)
  if (!(node instanceof HTMLButtonElement)) throw new Error('Missing button ' + id)
  return node
}

function editor(side: Side) {
  const warning = element(side + '-warning')
  const view = payloadEditor({
    parent: element(side),
    label: element(side + '-label'),
    warning,
    hint: side === 'before' ? 'Paste your original payload' : 'Paste your updated payload',
    initialValue: raw[side],
    onInput(value) {
      cancelComparison()
      for (const { id } of copyActions) button(id).disabled = true
      raw[side] = value
      scheduleSave()
      window.clearTimeout(pending)
      pending = window.setTimeout(update, 90)
    },
    normalizePaste(value) {
      if (value.length >= backgroundThreshold) return value
      const parsed = parseInput(value, mode)
      return parsed.kind === 'json' ? formatJson(parsed.value) : value
    },
  })
  return { view, warning, meta: element(side + '-meta') }
}

const panes = { before: element('before-diff'), after: element('after-diff') }
const pathList = element('path-list')
const sort = input('sort')
const collapse = input('collapse')
const ignoreArrays = input('ignore-arrays')
const mask = input('mask')
const expanded = new Set<number>()
const saved = readWorkspace()
const raw = saved ? { before: saved.before, after: saved.after } : { ...sample }
let mode: Mode = saved?.mode ?? 'auto'
if (saved) {
  sort.checked = saved.sortKeys
  collapse.checked = saved.collapse
  ignoreArrays.checked = saved.ignoreArrayOrder
  mask.checked = saved.mask
  document.querySelector<HTMLInputElement>('input[name="mode"][value="' + mode + '"]')!.checked = true
}
const editors = { before: editor('before'), after: editor('after') }
type DisplayComparison = Omit<Comparison, 'rows' | 'changes'> & {
  rows: Pick<DiffRow[], 'length' | 'at'>
  changes: Pick<Change[], 'length' | 'at'>
}
let comparison: DisplayComparison = prepareComparison({ ...compareRequest(), before: '', after: '' })
let resultWorker: Worker | undefined
let copyReply: ((value: string) => void) | undefined
let comparisonWorker: Worker | undefined
let generation = 0
let saveTimer: number | undefined
const backgroundThreshold = 128 * 1024
let selected: number | undefined
let pending: number | undefined
let copyRequest = 0
let copyFeedback: number | undefined
const copyActions = [
  { id: 'copy-diff', label: 'Copy Full Diff', includeValues: true },
  { id: 'copy', label: 'Copy Changed Paths', includeValues: false },
]
let visibleRows: number[] | undefined
const folds = new Map<number, number>()
const diffLists = {
  before: virtualList(panes.before, 24, index => diffDisplayLine('before', index)),
  after: virtualList(panes.after, 24, index => diffDisplayLine('after', index)),
}
const paths = virtualList(pathList, 52, pathItem)

function create<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function compareRequest(format = false) {
  return { ...raw, mode, sortKeys: sort.checked, ignoreArrayOrder: ignoreArrays.checked, mask: mask.checked, format }
}

function flushSave() {
  if (saveTimer === undefined) return
  window.clearTimeout(saveTimer)
  saveTimer = undefined
  const ok = saveWorkspace({ ...raw, mode, sortKeys: sort.checked, collapse: collapse.checked,
    ignoreArrayOrder: ignoreArrays.checked, mask: mask.checked })
  element('save-status').textContent = ok ? '' : 'Browser storage could not save this workspace for refresh.'
}

function scheduleSave() {
  window.clearTimeout(saveTimer)
  saveTimer = window.setTimeout(() => {
    // localStorage is synchronous. Let a pending comparison paint first.
    if (pending !== undefined || comparisonWorker) scheduleSave()
    else flushSave()
  }, 800)
}

window.addEventListener('pagehide', flushSave)

function resetCopy() {
  window.clearTimeout(copyFeedback)
  copyFeedback = undefined
  copyReply?.('')
  copyReply = undefined
  copyRequest++
  for (const { id, label } of copyActions) element(id + '-label').textContent = label
  element('copy-status').textContent = ''
}

function cancelComparison() {
  comparisonWorker?.terminate()
  comparisonWorker = undefined
  element('compare-status').textContent = ''
}

function update(resetPosition = false, format = false) {
  window.clearTimeout(pending)
  pending = undefined
  cancelComparison()
  const reusableWorker = resultWorker
  const current = ++generation
  resultWorker = undefined
  const request = compareRequest(format)
  resetCopy()

  function show(result: DisplayComparison) {
    comparison = result
    if (result.formatted) {
      Object.assign(raw, result.formatted)
      scheduleSave()
    }
    selected = undefined
    expanded.clear()
    renderEditors()
    renderDiff()
    renderPaths()
    if (resetPosition) {
      for (const side of sides) {
        panes[side].scrollTo(0, 0)
        editors[side].view.resetScroll()
      }
      pathList.scrollTop = 0
    }
  }

  if (request.before.length + request.after.length < backgroundThreshold) {
    reusableWorker?.terminate()
    show(prepareComparison(request))
    return
  }

  const worker = reusableWorker ?? new CompareWorker()
  comparisonWorker = worker
  if (mask.checked) renderEditors(true)
  element('compare-status').textContent = 'Comparing…'
  for (const { id } of copyActions) button(id).disabled = true
  button('format').disabled = true
  const pages = { rows: new Map<number, Page>(), changes: new Map<number, Page>() }
  const requested = new Set<string>()
  function put(page: Page) {
    const cache = pages[page.list]
    cache.set(page.start, page)
    if (cache.size > 64) cache.delete(cache.keys().next().value!)
    requested.delete(page.list + page.start)
  }
  function list<T>(name: ListName, length: number) {
    return { length, at(index: number) {
      if (index < 0 || index >= length) return undefined
      const start = Math.floor(index / pageSize) * pageSize
      const cached = pages[name].get(start)
      if (cached) return cached.items[index - start] as T
      const key = name + start
      if (resultWorker === worker && generation === current && !requested.has(key)) {
        requested.add(key)
        worker.postMessage({ kind: 'page', generation: current, list: name, start })
      }
      return undefined
    } }
  }
  worker.onmessage = (event: MessageEvent<WorkerResponse>) => {
    const message = event.data
    if (message.generation !== current) return
    if (message.kind === 'ready' && comparisonWorker === worker) {
      comparisonWorker = undefined
      resultWorker = worker
      element('compare-status').textContent = ''
      message.initial.forEach(put)
      show({ ...message.metadata, rows: list<DiffRow>('rows', message.rows), changes: list<Change>('changes', message.changes) })
    } else if (resultWorker === worker && message.kind === 'page') {
      put(message.page)
      if (message.page.list === 'changes') paths.refresh(message.page.start, pageSize)
      else for (const side of sides) diffLists[side].refresh()
    } else if (resultWorker === worker && message.kind === 'copy' && message.id === copyRequest) {
      copyReply?.(message.text)
      copyReply = undefined
    }
  }
  worker.onerror = event => {
    if (comparisonWorker !== worker) return
    event.preventDefault()
    cancelComparison()
    element('compare-status').textContent = 'Comparison failed. Edit an input to retry.'
  }
  worker.postMessage({ kind: 'compare', generation: current, request })
}

const labels = { empty: 'Empty', json: 'JSON', env: '.ENV', text: 'Text' }

function renderEditors(waiting = false) {
  for (const side of sides) {
    const { view, meta, warning } = editors[side]
    const parsed = comparison.inputs[side]
    const value = mask.checked ? (waiting ? '' : comparison.masked?.[side] ?? '') : raw[side]
    view.set(value, mask.checked, parsed.kind === 'error')
    const lines = view.lineCount
    const format = parsed.kind === 'error' ? labels[parsed.format] : labels[parsed.kind]
    meta.textContent = format + ' · ' + lines + (lines === 1 ? ' line' : ' lines')
    warning.hidden = parsed.kind !== 'error'
    warning.textContent = parsed.kind === 'error' ? 'Line ' + parsed.line + ' · ' + parsed.message : ''
  }
  button('format').disabled = !sides.some(side => {
    const { kind } = comparison.inputs[side]
    return kind === 'json' || kind === 'env'
  })
  button('format').title = 'Format JSON and .env inputs'
  button('clear').disabled = !raw.before && !raw.after
}

function highlight(text: string, code: HTMLElement) {
  const pattern = /"(?:\\.|[^"\\])*"(?=\s*:)|"(?:\\.|[^"\\])*"|\b(?:true|false|null)\b|(?<![\w.])-?\d+(?:\.\d+)?(?:e[+-]?\d+)?|\*{3}/gi
  let cursor = 0
  for (const match of text.matchAll(pattern)) {
    const word = match[0]
    code.append(text.slice(cursor, match.index))
    const type = word[0] === '"'
      ? (/^\s*:/.test(text.slice(match.index + word.length)) ? 'key' : 'string')
      : /^[\d-]/.test(word) ? 'number' : 'literal'
    code.append(create('span', 'token-' + type, word))
    cursor = match.index + word.length
  }
  code.append(text.slice(cursor))
}

function diffLine(row: DiffRow, side: Side, index: number) {
  const cell = row[side]
  const kind = (side === 'before' ? row.beforeKind : row.afterKind) ?? row.kind
  const line = create('div', 'diff-line ' + (cell ? kind : 'gap'))
  line.dataset.row = String(index)
  if (selected !== undefined && cell?.changeId === selected) line.classList.add('chosen')
  const number = create('span', 'line-number', cell ? String(cell.number) : '')
  const marker = create('span', 'line-marker', cell ? markers[kind] : '')
  marker.setAttribute('aria-hidden', 'true')
  const code = create('code', 'line-code')
  if (cell) {
    const text = mask.checked ? cell.masked : cell.text
    if (comparison.format === 'json' && text.length < 4_096) highlight(text, code)
    else code.textContent = text
  }
  line.append(number, marker, code)
  return line
}

function diffDisplayLine(side: Side, index: number) {
  const row = visibleRows?.[index] ?? index
  if (row >= 0) {
    const data = comparison.rows.at(row)
    return data ? diffLine(data, side, row) : create('div', 'diff-line gap')
  }
  const start = ~row
  const count = (folds.get(start) ?? start + 1) - start
  const fold = create('button', 'fold', expanded.has(start) ? '⌃  Hide ' + count + ' unchanged'
    : '⋯  ' + count + ' unchanged ' + (count === 1 ? 'line' : 'lines'))
  fold.type = 'button'
  fold.dataset.fold = String(start)
  fold.setAttribute('aria-expanded', String(expanded.has(start)))
  return fold
}

function renderDiff() {
  const { rows, stats, widths, unchanged } = comparison
  folds.clear()
  visibleRows = undefined
  if (collapse.checked && unchanged.length) {
    visibleRows = []
    let index = 0
    for (const [start, end] of unchanged) {
      while (index < start) visibleRows.push(index++)
      folds.set(start, end)
      visibleRows.push(~start)
      if (expanded.has(start)) while (index < end) visibleRows.push(index++)
      index = end
    }
    while (index < rows.length) visibleRows.push(index++)
  }

  const invalid = sides.some(side => comparison.inputs[side].kind === 'error')
  const message = element('diff-message')
  message.hidden = rows.length > 0
  message.textContent = invalid ? 'Fix the input warning to compare payloads.' : 'Paste a payload to see the diff.'
  const columns = mask.checked ? { before: widths.maskedBefore, after: widths.maskedAfter } : widths
  for (const side of sides) {
    diffLists[side].show(visibleRows?.length ?? rows.length, 'calc(64px + ' + columns[side] + 'ch)')
  }
  element('added').textContent = '+' + stats.added + ' added'
  element('removed').textContent = '−' + stats.removed + ' removed'
  element('modified').textContent = '~' + stats.modified + ' modified'
}

function pathItem(index: number) {
  const change = comparison.changes.at(index)
  const path = create('button', 'path-item ' + (change?.kind ?? ''))
  path.type = 'button'
  path.dataset.change = String(index)
  path.setAttribute('aria-pressed', String(selected === index))
  if (!change) {
    path.setAttribute('aria-label', 'Loading change')
    return path
  }
  path.title = change.beforePath && change.afterPath && change.beforePath !== change.afterPath
    ? 'Before ' + change.beforePath + ' → After ' + change.afterPath : change.path
  const mark = create('span', 'path-marker', markers[change.kind])
  mark.setAttribute('aria-hidden', 'true')
  const address = create('span', 'path-address', change.path)
  const value = (text: string | undefined) => text === undefined ? '∅' : mask.checked ? '***' : text || '""'
  const detail = create('span', 'path-detail', value(change.before) + ' → ' + value(change.after))
  const arrow = create('span', 'path-arrow', '↗')
  arrow.setAttribute('aria-hidden', 'true')
  path.append(mark, address, detail, arrow)
  return path
}

function renderPaths() {
  const { changes, format, rows } = comparison
  const title = format === 'env' ? 'Changed keys' : format === 'text' ? 'Changed lines' : 'Changed paths'
  element('paths-heading').textContent = title
  element('paths-count').textContent = String(changes.length)
  for (const { id } of copyActions) button(id).disabled = changes.length === 0 || comparisonWorker !== undefined
  if (changes.length) paths.show(changes.length)
  else {
    const firstRun = comparison.unchanged[0]
    const order = rows.length > 0 && !(firstRun?.[0] === 0 && firstRun[1] === rows.length)
    const message = order ? 'Only key order changed.' : rows.length ? 'No changes found.' : 'Changes appear here when you compare payloads.'
    paths.clear(create('p', 'path-empty', message))
  }
}

function jumpTo(index: number) {
  const row = comparison.jumpRows[index]
  if (row === undefined || row < 0) return
  selected = index
  for (const item of pathList.querySelectorAll<HTMLButtonElement>('.path-item')) {
    item.setAttribute('aria-pressed', String(item.dataset.change === String(index)))
  }
  const position = visibleRows?.indexOf(row) ?? row
  for (const side of sides) diffLists[side].reveal(position, true)
  const side = comparison.changes.at(index)?.kind === 'removed' ? 'before' : 'after'
  const pane = panes[side]
  const bounds = pane.getBoundingClientRect()
  if (bounds.top < 0 || bounds.bottom > window.innerHeight) {
    pane.scrollIntoView({ block: 'center' })
  }
  pane.focus({ preventScroll: true })
}

function eventButton(event: Event, selector: string): HTMLButtonElement | null {
  return event.target instanceof Element ? event.target.closest<HTMLButtonElement>(selector) : null
}

pathList.addEventListener('click', event => {
  const path = eventButton(event, '[data-change]')
  if (path) jumpTo(Number(path.dataset.change))
})

pathList.addEventListener('keydown', event => {
  const path = eventButton(event, '[data-change]')
  if (!path) return
  const index = Number(path.dataset.change)
  const last = comparison.changes.length - 1
  const next = event.key === 'ArrowDown' ? Math.min(index + 1, last)
    : event.key === 'ArrowUp' ? Math.max(index - 1, 0)
    : event.key === 'Home' ? 0 : event.key === 'End' ? last : undefined
  if (next === undefined) return
  event.preventDefault()
  paths.reveal(next)
  pathList.querySelector<HTMLElement>('[data-change="' + next + '"]')?.focus({ preventScroll: true })
})

const scrollTargets = new Map<HTMLElement, { top: number; left: number }>()
for (const side of sides) {
  const pane = panes[side]
  const other = panes[side === 'before' ? 'after' : 'before']
  pane.addEventListener('scroll', () => {
    const target = scrollTargets.get(pane)
    scrollTargets.delete(pane)
    if (target?.top === pane.scrollTop && target.left === pane.scrollLeft) return
    other.scrollTo(pane.scrollLeft, pane.scrollTop)
    scrollTargets.set(other, { left: other.scrollLeft, top: other.scrollTop })
  })
  pane.addEventListener('click', event => {
    const fold = eventButton(event, '[data-fold]')
    if (!fold) return
    const index = Number(fold.dataset.fold)
    if (expanded.has(index)) expanded.delete(index)
    else expanded.add(index)
    const scroll = pane.scrollTop
    renderDiff()
    pane.scrollTop = scroll
    other.scrollTop = scroll
    pane.querySelector<HTMLButtonElement>('[data-fold="' + index + '"]')?.focus({ preventScroll: true })
  })

}

for (const option of document.querySelectorAll<HTMLInputElement>('input[name="mode"]')) {
  option.addEventListener('change', () => {
    const value = option.value
    if (value === 'auto' || value === 'json' || value === 'env' || value === 'text') {
      mode = value
      scheduleSave()
      update(true)
    }
  })
}

for (const toggle of [sort, ignoreArrays]) {
  toggle.addEventListener('change', () => {
    scheduleSave()
    update()
  })
}
collapse.addEventListener('change', () => {
  scheduleSave()
  if (pending !== undefined) update()
  expanded.clear()
  renderDiff()
  for (const side of sides) panes[side].scrollTop = 0
})
mask.addEventListener('change', () => {
  scheduleSave()
  renderDiff()
  renderPaths()
  if (!mask.checked) renderEditors()
  update()
})

button('sample').addEventListener('click', () => {
  mode = 'auto'
  const auto = document.querySelector<HTMLInputElement>('input[name="mode"][value="auto"]')
  if (auto) auto.checked = true
  Object.assign(raw, sample)
  scheduleSave()
  update(true)
})
button('swap').addEventListener('click', () => {
  const before = raw.before
  raw.before = raw.after
  raw.after = before
  scheduleSave()
  update(true)
})
button('format').addEventListener('click', () => update(false, true))
button('clear').addEventListener('click', () => {
  raw.before = ''
  raw.after = ''
  scheduleSave()
  flushSave()
  update(true)
  editors.before.view.focus()
})
for (const { id, includeValues } of copyActions) {
  button(id).addEventListener('click', async () => {
    if (pending !== undefined) update()
    if (comparisonWorker || !comparison.changes.length) return
    resetCopy()
    const request = copyRequest
    const worker = resultWorker
    const clipboard = worker ? new Promise<string>(resolve => {
      copyReply = resolve
      worker.postMessage({ kind: 'copy', generation, id: request, includeValues, mask: mask.checked })
    }) : copyText(comparison.changes as Change[], comparison.stats, includeValues, mask.checked)
    if (request !== copyRequest) return
    let status = 'Copied'
    try {
      if (clipboard instanceof Promise && typeof ClipboardItem !== 'undefined') {
        const contents = clipboard.then(text => {
          if (request !== copyRequest) throw new Error('Copy superseded')
          return new Blob([text], { type: 'text/plain' })
        })
        await navigator.clipboard.write([new ClipboardItem({ 'text/plain': contents })])
      } else {
        const text = await clipboard
        if (request !== copyRequest) return
        await navigator.clipboard.writeText(text)
      }
    } catch {
      status = 'Clipboard unavailable'
    }
    if (request !== copyRequest) return
    element(id + '-label').textContent = status
    element('copy-status').textContent = status === 'Copied' && includeValues && mask.checked
      ? 'Copied full diff with values masked' : status
    copyFeedback = window.setTimeout(resetCopy, 3_000)
  })
}

update(true)
