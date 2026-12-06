import '@fontsource-variable/bricolage-grotesque/wght.css'
import '@fontsource/ibm-plex-mono/latin-400.css'
import '@fontsource/ibm-plex-mono/latin-500.css'
import './style.css'
import { compareInputs, formatJson, type DiffRow } from './diff.ts'
import { parseInput, type Mode, type Parsed } from './parser.ts'
import { sample } from './sample.ts'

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

function editor(id: Side) {
  const textarea = element(id)
  if (!(textarea instanceof HTMLTextAreaElement)) throw new Error('Missing editor ' + id)
  return { textarea, lineCount: 1, meta: element(id + '-meta'), gutter: element(id + '-gutter'), warning: element(id + '-warning') }
}

const editors = { before: editor('before'), after: editor('after') }
const panes = { before: element('before-diff'), after: element('after-diff') }
const pathList = element('path-list')
const sort = input('sort')
const collapse = input('collapse')
const ignoreArrays = input('ignore-arrays')
const mask = input('mask')
const expanded = new Set<number>()
const raw = { ...sample }
let mode: Mode = 'auto'
let comparison = calculate()
let selected: number | undefined
let pending: number | undefined
let copyRequest = 0
let copyFeedback: number | undefined
const copyActions = [
  { id: 'copy-diff', label: 'Copy Full Diff', includeValues: true },
  { id: 'copy', label: 'Copy Changed Paths', includeValues: false },
]
let jumpRows = new Map<number, number>()

function create<K extends keyof HTMLElementTagNameMap>(tag: K, className: string, text?: string): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function calculate() {
  return compareInputs({ ...raw, mode, sortKeys: sort.checked, ignoreArrayOrder: ignoreArrays.checked })
}

function resetCopy() {
  window.clearTimeout(copyFeedback)
  copyFeedback = undefined
  copyRequest++
  for (const { id, label } of copyActions) element(id + '-label').textContent = label
  element('copy-status').textContent = ''
}

function update(resetPosition = false) {
  window.clearTimeout(pending)
  pending = undefined
  comparison = calculate()
  selected = undefined
  expanded.clear()
  resetCopy()
  renderEditors()
  renderDiff()
  renderPaths()
  if (resetPosition) {
    for (const side of sides) {
      panes[side].scrollTo(0, 0)
      editors[side].textarea.scrollTo(0, 0)
    }
    pathList.scrollTop = 0
  }
}

function maskedInput(value: string, parsed: Parsed): string {
  if (parsed.kind === 'json') return formatJson(parsed.value, { mask: true })
  if (parsed.kind === 'env') return [...parsed.value.keys()].map(key => key + '=***').join('\n')
  return value.split('\n').map(line => line ? '***' : '').join('\n')
}

function renderGutter(side: Side) {
  const { textarea, gutter, lineCount } = editors[side]
  const parsed = comparison.inputs[side]
  const start = Math.floor(textarea.scrollTop / 20)
  const end = Math.min(lineCount, start + Math.ceil(textarea.clientHeight / 20) + 1)
  const fragment = document.createDocumentFragment()
  for (let i = start + 1; i <= end; i++) {
    fragment.append(create('span', parsed.kind === 'error' && parsed.line === i && !mask.checked ? 'invalid' : '', String(i)))
  }
  gutter.style.marginTop = -(textarea.scrollTop % 20) + 'px'
  gutter.replaceChildren(fragment)
}

const labels = { empty: 'Empty', json: 'JSON', env: '.ENV', text: 'Text' }

function renderEditors() {
  for (const side of sides) {
    const { textarea, meta, warning } = editors[side]
    const parsed = comparison.inputs[side]
    const value = mask.checked ? maskedInput(raw[side], parsed) : raw[side]
    if (textarea.value !== value) textarea.value = value
    textarea.readOnly = mask.checked
    const lines = value ? value.split('\n').length : 0
    editors[side].lineCount = Math.max(1, lines)
    const format = parsed.kind === 'error' ? labels[parsed.format] : labels[parsed.kind]
    meta.textContent = format + ' · ' + lines + (lines === 1 ? ' line' : ' lines')
    warning.hidden = parsed.kind !== 'error'
    textarea.setAttribute('aria-invalid', String(parsed.kind === 'error'))
    warning.textContent = parsed.kind === 'error' ? 'Line ' + parsed.line + ' · ' + parsed.message : ''
    renderGutter(side)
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
  let kind = row.kind
  if (row.kind === 'modified' && row.before?.identity !== row.after?.identity) {
    if (cell?.changes.some(id => comparison.changes[id].kind === 'modified')) kind = 'modified'
    else kind = side === 'before' ? 'removed' : 'added'
  }
  const line = create('div', 'diff-line ' + (cell ? kind : 'gap'))
  line.dataset.row = String(index)
  if (cell?.changes.includes(selected ?? -1)) line.classList.add('chosen')
  const number = create('span', 'line-number', cell ? String(cell.number) : '')
  const marker = create('span', 'line-marker', cell ? markers[kind] : '')
  marker.setAttribute('aria-hidden', 'true')
  const code = create('code', 'line-code')
  if (cell) {
    const text = mask.checked ? cell.masked : cell.text
    if (comparison.format === 'json') highlight(text, code)
    else code.textContent = text
  }
  line.append(number, marker, code)
  return line
}

function renderDiff() {
  const fragments = { before: document.createDocumentFragment(), after: document.createDocumentFragment() }
  const { rows, stats } = comparison
  jumpRows = new Map()
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (collapse.checked && row.kind === 'same') {
      let end = index + 1
      while (rows[end]?.kind === 'same') end++
      const count = end - index
      for (const side of sides) {
        const fold = create('button', 'fold', expanded.has(index) ? '⌃  Hide ' + count + ' unchanged'
          : '⋯  ' + count + ' unchanged ' + (count === 1 ? 'line' : 'lines'))
        fold.type = 'button'
        fold.dataset.fold = String(index)
        fold.setAttribute('aria-expanded', String(expanded.has(index)))
        fragments[side].append(fold)
      }
      if (expanded.has(index)) {
        for (let i = index; i < end; i++) {
          for (const side of sides) fragments[side].append(diffLine(rows[i], side, i))
        }
      }
      index = end - 1
    } else {
      for (const side of sides) {
        for (const id of row[side]?.changes ?? []) if (!jumpRows.has(id)) jumpRows.set(id, index)
        fragments[side].append(diffLine(row, side, index))
      }
    }
  }
  for (const side of sides) panes[side].replaceChildren(fragments[side])
  const invalid = sides.some(side => comparison.inputs[side].kind === 'error')
  const message = element('diff-message')
  message.hidden = rows.length > 0
  message.textContent = invalid ? 'Fix the input warning to compare payloads.' : 'Paste a payload to see the diff.'
  element('added').textContent = '+' + stats.added + ' added'
  element('removed').textContent = '−' + stats.removed + ' removed'
  element('modified').textContent = '~' + stats.modified + ' modified'
}

function renderPaths() {
  const { changes, format, rows } = comparison
  const title = format === 'env' ? 'Changed keys' : format === 'text' ? 'Changed lines' : 'Changed paths'
  element('paths-heading').textContent = title
  element('paths-count').textContent = String(changes.length)
  for (const { id } of copyActions) button(id).disabled = changes.length === 0
  const fragment = document.createDocumentFragment()
  changes.forEach((change, index) => {
    const path = create('button', 'path-item ' + change.kind)
    path.type = 'button'
    path.dataset.change = String(index)
    path.setAttribute('aria-pressed', String(selected === index))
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
    fragment.append(path)
  })
  if (!changes.length) {
    const order = rows.some(row => row.kind !== 'same')
    const message = order ? 'Only key order changed.' : rows.length ? 'No changes found.' : 'Changes appear here when you compare payloads.'
    fragment.append(create('p', 'path-empty', message))
  }
  pathList.replaceChildren(fragment)
}

function jumpTo(index: number) {
  const row = jumpRows.get(index)
  if (row === undefined) return
  selected = index
  for (const item of pathList.querySelectorAll<HTMLButtonElement>('.path-item')) {
    item.setAttribute('aria-pressed', String(item.dataset.change === String(index)))
  }
  for (const side of sides) {
    const pane = panes[side]
    pane.querySelectorAll('.chosen').forEach(node => node.classList.remove('chosen'))
    const target = pane.querySelector<HTMLElement>('[data-row="' + row + '"]')
    if (!target) continue
    target.classList.add('chosen')
    pane.scrollTop = target.offsetTop - Math.max(0, (pane.clientHeight - target.offsetHeight) / 2)
  }
  const side = comparison.changes[index].kind === 'removed' ? 'before' : 'after'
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

  const { textarea } = editors[side]
  textarea.addEventListener('scroll', () => renderGutter(side))
  textarea.addEventListener('input', () => {
    if (mask.checked) return
    raw[side] = textarea.value
    editors[side].lineCount = textarea.value.split('\n').length
    renderGutter(side)
    window.clearTimeout(pending)
    pending = window.setTimeout(update, 90)
  })
  textarea.addEventListener('paste', event => {
    if (mask.checked || textarea.selectionStart !== 0 || textarea.selectionEnd !== textarea.value.length) return
    const pasted = event.clipboardData?.getData('text/plain')
    if (!pasted) return
    const parsed = parseInput(pasted, mode)
    if (parsed.kind !== 'json') return
    event.preventDefault()
    const normalized = formatJson(parsed.value)
    textarea.setRangeText(normalized, 0, textarea.value.length, 'end')
    raw[side] = normalized
    update()
  })
}

new ResizeObserver(() => sides.forEach(renderGutter)).observe(editors.before.textarea)

for (const option of document.querySelectorAll<HTMLInputElement>('input[name="mode"]')) {
  option.addEventListener('change', () => {
    const value = option.value
    if (value === 'auto' || value === 'json' || value === 'env' || value === 'text') {
      mode = value
      update(true)
    }
  })
}

sort.addEventListener('change', () => update())
ignoreArrays.addEventListener('change', () => update())
collapse.addEventListener('change', () => {
  if (pending !== undefined) update()
  expanded.clear()
  renderDiff()
  for (const side of sides) panes[side].scrollTop = 0
})
mask.addEventListener('change', () => {
  resetCopy()
  if (pending !== undefined) update()
  else {
    renderEditors()
    renderDiff()
    renderPaths()
  }
})

button('sample').addEventListener('click', () => {
  mode = 'auto'
  const auto = document.querySelector<HTMLInputElement>('input[name="mode"][value="auto"]')
  if (auto) auto.checked = true
  Object.assign(raw, sample)
  update(true)
})
button('swap').addEventListener('click', () => {
  const before = raw.before
  raw.before = raw.after
  raw.after = before
  update(true)
})
button('format').addEventListener('click', () => {
  for (const side of sides) {
    const parsed = parseInput(raw[side], mode)
    if (parsed.kind === 'json') raw[side] = formatJson(parsed.value, { sortKeys: sort.checked })
    if (parsed.kind === 'env') raw[side] = parsed.formatted
  }
  update()
})
button('clear').addEventListener('click', () => {
  raw.before = ''
  raw.after = ''
  update(true)
  editors.before.textarea.focus()
})
function fullDiffText() {
  const { changes, stats } = comparison
  const summary = '+' + stats.added + ' added | -' + stats.removed + ' removed | ~' + stats.modified + ' modified'
  const blocks = changes.map(change => {
    const heading = markers[change.kind] + ' ' + change.path
    const values = sides.map(side => {
      const sidePath = side === 'before' ? change.beforePath : change.afterPath
      const label = side === 'before' ? 'Before' : 'After'
      const location = sidePath && sidePath !== change.path ? ' (' + sidePath + ')' : ''
      const value = change[side]
      const text = value === undefined ? '(missing)' : mask.checked ? '***' : value || '""'
      return '  ' + label + location + ': ' + text.replace(/\r\n?|\n/g, '\n    ')
    })
    return [heading, ...values].join('\n')
  })
  return [summary, ...blocks].join('\n\n')
}

for (const { id, includeValues } of copyActions) {
  button(id).addEventListener('click', async () => {
    if (pending !== undefined) update()
    if (!comparison.changes.length) return
    resetCopy()
    const request = copyRequest
    const clipboard = includeValues
      ? fullDiffText()
      : [...new Set(comparison.changes.map(change => change.path))].join('\n')
    let status = 'Copied'
    try {
      await navigator.clipboard.writeText(clipboard)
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
