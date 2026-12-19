import { copyText, pageSize, prepareComparison, prepareEditors, type CompareRequest, type ListName, type Page, type WorkerResponse } from './comparison.ts'
import { arraysAlignByIndex, equalScalar, jsonPath, jsonText, type Change, type DiffRow } from './diff.ts'
import { isObject, type JsonValue } from './parser.ts'
import { buildSearchIndex, indexRows } from './search.ts'

type Ready = Extract<WorkerResponse, { kind: 'ready' }>
interface WorkerComparison {
  metadata: Ready['metadata']
  rows: number
  changes: number
  page(list: ListName, start: number): Page
  copy(includeValues: boolean, mask: boolean): string
  searchIndex(): ReturnType<typeof buildSearchIndex>
}

type JsonObject = Record<string, JsonValue>
type Container = JsonObject | JsonValue[]
type Key = string | number
function valueAt(container: Container, key: Key) {
  return Array.isArray(container) ? container[Number(key)] : container[key]
}

function labelOf(key: Key) {
  return typeof key === 'number' ? '' : quote(key) + ': '
}

// Quotes, controls, and lone UTF-16 surrogates can expand during serialization.
const needsEscaping = /["\\\u0000-\u001f\ud800-\udfff]/

function quote(text: string) {
  return needsEscaping.test(text) ? JSON.stringify(text) : '"' + text + '"'
}

function quotedWidth(text: string) {
  return needsEscaping.test(text) ? JSON.stringify(text).length : text.length + 2
}

function scalarWidth(value: JsonValue) {
  if (typeof value === 'string') return quotedWidth(value)
  return String(value).length
}

function scalarText(value: JsonValue) {
  return typeof value === 'string' ? quote(value) : String(value)
}

interface Parent {
  left: Container
  right: Container
  path: string
  indent: string
  lastKey: Key
}

// An aligned object only needs one key per leaf and a reference to its parent.
// Container rows store their literal text. Materialize cells and paths by page.
function indexAlignedJson(left: Container, right: Container, request: CompareRequest): WorkerComparison | undefined {
  const keys: Key[] = []
  const parents: (Parent | undefined)[] = []
  const changed: number[] = []
  const unchanged: [number, number][] = []
  const widths = { before: 0, after: 0, maskedBefore: 0, maskedAfter: 0 }
  let runStart = 0

  function literal(text: string) {
    keys.push(text)
    parents.push(undefined)
    widths.before = Math.max(widths.before, text.length)
    widths.after = Math.max(widths.after, text.length)
    widths.maskedBefore = Math.max(widths.maskedBefore, text.length)
  }

  function visit(a: Container, b: Container, path: string, prefix: string, suffix: string, indent: string): boolean {
    const array = Array.isArray(a)
    let names: string[] | undefined
    let count: number
    if (array) {
      if (!Array.isArray(b) || request.ignoreArrayOrder || !arraysAlignByIndex(a, b)) return false
      count = a.length
    } else {
      if (Array.isArray(b)) return false
      names = Object.keys(a)
      const other = Object.keys(b)
      if (names.length !== other.length) return false
      if (!names.every((key, i) => key === other[i] || (request.sortKeys && Object.hasOwn(b, key)))) return false
      if (request.sortKeys) names.sort()
      count = names.length
    }
    const open = array ? '[' : '{'
    const close = array ? ']' : '}'
    if (!count) {
      literal(prefix + open + close + suffix)
      return true
    }
    literal(prefix + open)
    const parent = { left: a, right: b, path, indent: indent + '  ', lastKey: names ? names[count - 1] : count - 1 }
    for (let index = 0; index < count; index++) {
      const key = names ? names[index] : index
      const l = valueAt(a, key)
      const r = valueAt(b, key)
      const comma = key !== parent.lastKey
      if ((isObject(l) && isObject(r)) || (Array.isArray(l) && Array.isArray(r))) {
        if (!visit(l, r, jsonPath(path, key), parent.indent + labelOf(key), comma ? ',' : '', parent.indent)) return false
      } else {
        if (Array.isArray(l) || Array.isArray(r) || isObject(l) || isObject(r)) return false
        const row = keys.length
        if (!equalScalar(l, r)) {
          changed.push(row)
          if (runStart < row) unchanged.push([runStart, row])
          runStart = row + 1
        }
        keys.push(key)
        parents.push(parent)
        const labelWidth = typeof key === 'string' ? quotedWidth(key) + 2 : 0
        const framing = parent.indent.length + labelWidth + Number(comma)
        const leftWidth = scalarWidth(l)
        widths.before = Math.max(widths.before, framing + leftWidth)
        widths.after = Math.max(widths.after, framing + (l === r ? leftWidth : scalarWidth(r)))
        widths.maskedBefore = Math.max(widths.maskedBefore, framing + 5)
      }
    }
    literal(indent + close + suffix)
    return true
  }

  if (!visit(left, right, '$', '', '', '')) return
  if (runStart < keys.length) unchanged.push([runStart, keys.length])
  widths.maskedAfter = widths.maskedBefore
  const stats = { added: 0, removed: 0, modified: changed.length }

  function changeAt(index: number, mask = false): Change {
    const row = changed[index]
    const parent = parents[row]!
    const key = keys[row]
    const path = jsonPath(parent.path, key)
    return { kind: 'modified', path, beforePath: path, afterPath: path,
      before: mask ? '***' : jsonText(valueAt(parent.left, key)),
      after: mask ? '***' : jsonText(valueAt(parent.right, key)) }
  }

  function lineText(i: number, maskedOnly = false) {
    const parent = parents[i]
    const key = keys[i]
    if (!parent) {
      const text = String(key)
      return { before: text, after: text, masked: text }
    }
    const prefix = parent.indent + labelOf(key)
    const suffix = parent.lastKey === key ? '' : ','
    const masked = prefix + '"***"' + suffix
    if (maskedOnly) return { before: masked, after: masked, masked }
    const l = valueAt(parent.left, key)
    const r = valueAt(parent.right, key)
    const before = prefix + scalarText(l) + suffix
    return { before, after: l === r ? before : prefix + scalarText(r) + suffix, masked }
  }

  function rowPage(start: number): DiffRow[] {
    // Find the first change in this page, including when a jump skips many pages.
    let next = 0
    let end = changed.length
    while (next < end) {
      const mid = (next + end) >>> 1
      if (changed[mid] < start) next = mid + 1
      else end = mid
    }
    const items: DiffRow[] = []
    for (let i = start; i < Math.min(keys.length, start + pageSize); i++) {
      const number = i + 1
      const identity = String(number)
      const changeId = changed[next] === i ? next++ : undefined
      const line = lineText(i)
      const before = { identity, number, masked: line.masked, changeId, text: line.before }
      const after = line.before === line.after ? before : { ...before, text: line.after }
      items.push({ kind: changeId === undefined ? 'same' : 'modified', before, after })
    }
    return items
  }

  function* changes(mask: boolean) {
    for (let i = 0; i < changed.length; i++) yield changeAt(i, mask)
  }

  return {
    metadata: { inputs: { before: { kind: 'json' }, after: { kind: 'json' } }, format: 'json',
      unchanged, widths, stats, jumpRows: Int32Array.from(changed), formatted: undefined, masked: undefined },
    rows: keys.length, changes: changed.length,
    searchIndex() {
      return buildSearchIndex(keys.length, i => {
        const line = lineText(i, request.mask)
        return [line.before, line.after]
      })
    },
    page(list, start) {
      const items = list === 'rows' ? rowPage(start) :
        Array.from({ length: Math.min(pageSize, changed.length - start) }, (_, i) => changeAt(start + i))
      return { list, start, items }
    },
    copy(includeValues, mask) {
      if (includeValues) return copyText(changes(mask), stats, true, mask)
      return changed.map(row => jsonPath(parents[row]!.path, keys[row])).join('\n')
    },
  }
}

export function prepareWorkerComparison(request: CompareRequest, editors = prepareEditors(request)): WorkerComparison {
  const { before, after } = editors.inputs
  if (before.kind === 'json' && after.kind === 'json' &&
    (isObject(before.value) || Array.isArray(before.value)) && (isObject(after.value) || Array.isArray(after.value))) {
    const indexed = indexAlignedJson(before.value, after.value, request)
    if (indexed) {
      indexed.metadata.masked = editors.masked
      indexed.metadata.formatted = editors.formatted
      return indexed
    }
  }
  const { rows, changes, ...metadata } = prepareComparison(request, editors)
  return {
    metadata, rows: rows.length, changes: changes.length,
    searchIndex: () => indexRows(rows, request.mask),
    page(list, start) {
      const items = list === 'rows' ? rows.slice(start, start + pageSize) : changes.slice(start, start + pageSize)
      return { list, start, items }
    },
    copy: (includeValues, mask) => copyText(changes, metadata.stats, includeValues, mask),
  }
}
