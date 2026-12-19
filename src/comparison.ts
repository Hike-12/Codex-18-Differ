import { compareInputs, formatJson } from './diff.ts'
import { parseInput, type Mode, type Parsed } from './parser.ts'

export interface CompareRequest {
  before: string
  after: string
  mode: Mode
  sortKeys: boolean
  ignoreArrayOrder: boolean
  mask: boolean
  format: boolean
}

function prepareInput(raw: string, request: CompareRequest, read: typeof parseInput) {
  const parsed = read(raw, request.mode)
  if (request.format && parsed.kind === 'json') {
    const text = formatJson(parsed.value, { sortKeys: request.sortKeys })
    // Sorting changes the insertion order used by masked editors and copied object values.
    if (request.sortKeys && text !== raw) return { text, parsed: read(text, request.mode) }
    return { text, parsed }
  }
  return { text: request.format && parsed.kind === 'env' ? parsed.formatted : raw, parsed }
}

function describe(parsed: Parsed) {
  return parsed.kind === 'error' ? parsed : { kind: parsed.kind }
}

function maskedInput(value: string, parsed: Parsed) {
  if (parsed.kind === 'json') return formatJson(parsed.value, { mask: true })
  if (parsed.kind === 'env') return [...parsed.value.keys()].map(key => key + '=***').join('\n')
  return value.replace(/[^\n]+/g, '***')
}

export function prepareEditors(request: CompareRequest, read = parseInput) {
  const left = prepareInput(request.before, request, read)
  const right = request.before === request.after ? left : prepareInput(request.after, request, read)
  const before = left.text
  const after = right.text
  const maskedBefore = request.mask ? maskedInput(before, left.parsed) : undefined
  return {
    before, after, inputs: { before: left.parsed, after: right.parsed },
    formatted: request.format ? { before, after } : undefined,
    masked: maskedBefore === undefined ? undefined : {
      before: maskedBefore, after: left === right ? maskedBefore : maskedInput(after, right.parsed),
    },
  }
}

export function prepareComparison(request: CompareRequest, editors = prepareEditors(request)) {
  const { before, after, inputs, masked, formatted } = editors
  const { rows, changes, stats, format: kind } = compareInputs({ ...request, before, after }, inputs)
  const jumpRows = new Int32Array(changes.length).fill(-1)
  const widths = { before: 0, after: 0, maskedBefore: 0, maskedAfter: 0 }
  const unchanged: [number, number][] = []
  let run = -1
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    const leftId = row.before?.changeId
    const rightId = row.after?.changeId
    if (row.kind === 'modified' && row.before?.identity !== row.after?.identity) {
      row.beforeKind = leftId !== undefined && changes[leftId].kind === 'modified' ? 'modified' : 'removed'
      row.afterKind = rightId !== undefined && changes[rightId].kind === 'modified' ? 'modified' : 'added'
    }
    if (row.kind === 'same') {
      if (run < 0) run = index
    } else if (run >= 0) {
      unchanged.push([run, index])
      run = -1
    }
    if (leftId !== undefined && jumpRows[leftId] < 0) jumpRows[leftId] = index
    if (rightId !== undefined && jumpRows[rightId] < 0) jumpRows[rightId] = index
    widths.before = Math.max(widths.before, row.before?.text.length ?? 0)
    widths.after = Math.max(widths.after, row.after?.text.length ?? 0)
    widths.maskedBefore = Math.max(widths.maskedBefore, row.before?.masked.length ?? 0)
    widths.maskedAfter = Math.max(widths.maskedAfter, row.after?.masked.length ?? 0)
  }
  if (run >= 0) unchanged.push([run, rows.length])
  return {
    inputs: { before: describe(inputs.before), after: describe(inputs.after) },
    format: kind, rows, changes, stats, jumpRows, widths, unchanged,
    formatted, masked,
  }
}

export type Comparison = ReturnType<typeof prepareComparison>

export const pageSize = 256
export type ListName = 'rows' | 'changes'
export type Page = { list: ListName; start: number; items: Comparison['rows'] | Comparison['changes'] }
export type WorkerRequest = { kind: 'compare'; generation: number; request: CompareRequest } |
  { kind: 'page'; generation: number; list: ListName; start: number } |
  { kind: 'search'; generation: number; id: number; query: string; matchCase: boolean; cached: number[] } |
  { kind: 'copy'; generation: number; id: number; includeValues: boolean; mask: boolean }
export type WorkerResponse = { kind: 'ready'; generation: number; metadata: Omit<Comparison, ListName>; rows: number; changes: number; initial: Page[] } |
  { kind: 'search-index'; generation: number; starts: Uint32Array } |
  { kind: 'matches'; generation: number; id: number; offsets: Uint32Array<ArrayBuffer>; pages: Page[] } |
  { kind: 'page'; generation: number; page: Page } | { kind: 'copy'; generation: number; id: number; text: string }

export function copyText(changes: Iterable<Comparison['changes'][number]>, stats: Comparison['stats'], includeValues: boolean, mask: boolean) {
  if (!includeValues) {
    const paths = new Set<string>()
    for (const change of changes) paths.add(change.path)
    return [...paths].join('\n')
  }
  const lines = ['+' + stats.added + ' added | -' + stats.removed + ' removed | ~' + stats.modified + ' modified']
  const markers = { added: '+', removed: '\u2212', modified: '~' }
  for (const change of changes) {
    lines.push('', markers[change.kind] + ' ' + change.path)
    for (const side of ['before', 'after'] as const) {
      const path = side === 'before' ? change.beforePath : change.afterPath
      const label = side === 'before' ? 'Before' : 'After'
      const location = path && path !== change.path ? ' (' + path + ')' : ''
      const value = change[side]
      const text = value === undefined ? '(missing)' : mask ? '***' : value || '""'
      lines.push('  ' + label + location + ': ' + text.replace(/\r\n?|\n/g, '\n    '))
    }
  }
  return lines.join('\n')
}
