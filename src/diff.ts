import { diffArrays } from 'diff'
import { LosslessNumber, stringify } from 'lossless-json'
import { formatEnvEntry, isObject, parseInput, type JsonValue, type Mode, type Parsed } from './parser.ts'

type ChangeKind = 'added' | 'removed' | 'modified'
type RowKind = ChangeKind | 'same'
type PathSegment = string | number
type Slot<T> = T | undefined

export interface Change {
  kind: ChangeKind
  path: string
  beforePath?: string
  afterPath?: string
  before?: string
  after?: string
}

interface Cell {
  identity: string
  number: number
  text: string
  masked: string
  changeId?: number
}

export interface DiffRow {
  kind: RowKind
  beforeKind?: RowKind
  afterKind?: RowKind
  before?: Cell
  after?: Cell
}

interface CompareOptions {
  before: string
  after: string
  mode?: Mode
  sortKeys?: boolean
  ignoreArrayOrder?: boolean
}

interface TreeOptions {
  sortKeys?: boolean
  ignoreArrayOrder?: boolean
}

interface JsonNode {
  id: number
  path: string
  key: PathSegment | undefined
  value: JsonValue
  children: JsonNode[]
  changeId?: number
}

export function jsonPath(parent: string, key: PathSegment): string {
  if (typeof key === 'number') return parent + '[' + key + ']'
  return /^[A-Za-z_$][\w$]*$/.test(key) ? parent + '.' + key : parent + '[' + JSON.stringify(key) + ']'
}

function compareStrings(before: string, after: string): number {
  return before < after ? -1 : before > after ? 1 : 0
}

function numericKey(value: number | LosslessNumber): string {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    if (value === 0) return '0'
    const digits = String(Math.abs(value))
    return (value < 0 ? '-' : '') + digits.replace(/0+$/, '') + 'e' + (digits.length - 1)
  }
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e')
  const [integer, fractional = ''] = mantissa.replace('-', '').split('.')
  const digits = integer + fractional
  const start = digits.search(/[1-9]/)
  if (start < 0) return '0'
  const power = BigInt(exponent) + BigInt(integer.length - start - 1)
  return (mantissa.startsWith('-') ? '-' : '') + digits.slice(start).replace(/0+$/, '') + 'e' + power
}

function isNumber(value: JsonValue): value is number | LosslessNumber {
  return typeof value === 'number' || value instanceof LosslessNumber
}

export function jsonText(value: JsonValue): string {
  // Containers and lossless numbers require the lossless serializer.
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  return stringify(value)!
}

function fingerprint(value: JsonValue, ignoreArrayOrder: boolean): string {
  if (Array.isArray(value)) {
    const items = value.map(item => fingerprint(item, ignoreArrayOrder))
    if (ignoreArrayOrder) items.sort(compareStrings)
    return '[' + items.join(',') + ']'
  }
  if (isObject(value)) {
    return '{' + Object.keys(value).sort(compareStrings)
      .map(key => JSON.stringify(key) + ':' + fingerprint(value[key], ignoreArrayOrder)).join(',') + '}'
  }
  return isNumber(value) ? numericKey(value) : JSON.stringify(value)
}

function buildTree(value: JsonValue, options: TreeOptions, nextId: () => number): JsonNode {
  function build(current: JsonValue, path: string, key?: PathSegment): JsonNode {
    let children: JsonNode[] = []
    if (Array.isArray(current)) {
      children = current.map((item, index) => build(item, jsonPath(path, index), index))
      if (options.ignoreArrayOrder) {
        children = children.map(node => ({ node, token: fingerprint(node.value, true) }))
          .sort((a, b) => compareStrings(a.token, b.token)).map(({ node }) => node)
      }
    } else if (isObject(current)) {
      const keys = Object.keys(current)
      if (options.sortKeys) keys.sort(compareStrings)
      children = keys.map(name => build(current[name], jsonPath(path, name), name))
    }
    return { id: nextId(), path, key, value: current, children, changeId: undefined }
  }
  return build(value, '$')
}

function align<T>(before: T[], after: T[], key: (value: T) => string, unique = false): [Slot<T>, Slot<T>][] {
  const left = before.map(key)
  const right = after.map(key)
  const pairs: [Slot<T>, Slot<T>][] = []
  let a = 0
  let b = 0

  function gap(leftEnd: number, rightEnd: number) {
    while (a < leftEnd || b < rightEnd) {
      pairs.push([a < leftEnd ? before[a++] : undefined, b < rightEnd ? after[b++] : undefined])
    }
  }

  while (a < left.length && b < right.length && left[a] === right[b]) {
    pairs.push([before[a++], after[b++]])
  }
  let leftEnd = left.length
  let rightEnd = right.length
  while (leftEnd > a && rightEnd > b && left[leftEnd - 1] === right[rightEnd - 1]) {
    leftEnd--
    rightEnd--
  }

  if (a < leftEnd && b < rightEnd) {
    const maxEditLength = 256
    // The length difference is a lower bound on insertions and removals.
    const withinBudget = Math.abs((leftEnd - a) - (rightEnd - b)) <= maxEditLength
    const parts = !unique && withinBudget
      ? diffArrays(left.slice(a, leftEnd), right.slice(b, rightEnd), { maxEditLength })
      : undefined
    if (parts) {
      let nextA = a
      let nextB = b
      for (const part of parts) {
        if (part.removed) nextA += part.count
        else if (part.added) nextB += part.count
        else {
          gap(nextA, nextB)
          for (let i = 0; i < part.count; i++) pairs.push([before[a++], after[b++]])
          nextA = a
          nextB = b
        }
      }
    } else {
      const indexes = (items: string[], start: number, end: number) => {
        const positions = new Map<string, number>()
        for (let i = start; i < end; i++) {
          positions.set(items[i], positions.has(items[i]) ? -1 : i)
        }
        return positions
      }
      const positions = indexes(right, b, rightEnd)
      const leftPositions = unique ? undefined : indexes(left, a, leftEnd)
      const anchors: { left: number; right: number; previous: number }[] = []
      const tails: number[] = []
      // Unique, in-order matches split high-churn sequences without a quadratic search.
      for (let i = a; i < leftEnd; i++) {
        const match = positions.get(left[i])
        if (match === undefined || match < 0 || leftPositions?.get(left[i]) === -1) continue
        let low = 0
        let high = tails.length
        while (low < high) {
          const mid = (low + high) >>> 1
          if (anchors[tails[mid]].right < match) low = mid + 1
          else high = mid
        }
        const previous = low > 0 ? tails[low - 1] : -1
        tails[low] = anchors.length
        anchors.push({ left: i, right: match, previous })
      }
      const ordered = []
      for (let index = tails.at(-1) ?? -1; index >= 0; index = anchors[index].previous) ordered.push(anchors[index])
      for (let i = ordered.length - 1; i >= 0; i--) {
        const anchor = ordered[i]
        gap(anchor.left, anchor.right)
        pairs.push([before[a++], after[b++]])
      }
    }
  }
  gap(leftEnd, rightEnd)
  while (a < left.length) pairs.push([before[a++], after[b++]])
  return pairs
}

// With equal lengths, any insertion or deletion in the alignment adds a row.
export function arraysAlignByIndex(left: JsonValue[], right: JsonValue[]): boolean {
  if (left.length !== right.length) return false
  if (left.every((value, index) => value === right[index])) return true
  return align(left, right, value => fingerprint(value, false)).length === left.length
}

export function equalScalar(left: JsonValue, right: JsonValue): boolean {
  return left === right || ((left instanceof LosslessNumber || right instanceof LosslessNumber) &&
    isNumber(left) && isNumber(right) && numericKey(left) === numericKey(right))
}

function compareTrees(before: Slot<JsonNode>, after: Slot<JsonNode>, options: TreeOptions, changes: Change[]) {
  if (!before && !after) return
  if (before && after) {
    after.id = before.id
    if (Array.isArray(before.value) && Array.isArray(after.value)) {
      for (const [left, right] of align(before.children, after.children,
        node => fingerprint(node.value, options.ignoreArrayOrder ?? false))) {
        compareTrees(left, right, options, changes)
      }
      return
    }
    if (isObject(before.value) && isObject(after.value)) {
      if (before.children.length === after.children.length &&
        before.children.every((child, index) => child.key === after.children[index].key)) {
        before.children.forEach((child, index) => compareTrees(child, after.children[index], options, changes))
        return
      }
      const left = new Map(before.children.map(node => [node.key, node]))
      const right = new Map(after.children.map(node => [node.key, node]))
      for (const name of new Set([...left.keys(), ...right.keys()])) {
        compareTrees(left.get(name), right.get(name), options, changes)
      }
      return
    }
    if (equalScalar(before.value, after.value)) return
  }
  const id = changes.length
  if (before) before.changeId = id
  if (after) after.changeId = id
  changes.push({
    kind: before && after ? 'modified' : after ? 'added' : 'removed',
    path: after?.path ?? before?.path ?? '$',
    beforePath: before?.path,
    afterPath: after?.path,
    before: before && jsonText(before.value),
    after: after && jsonText(after.value),
  })
}

function jsonCells(root: Slot<JsonNode>): Cell[] {
  const lines: Cell[] = []
  function write(node: JsonNode, depth: number, comma: boolean, inherited?: number) {
    const indent = '  '.repeat(depth)
    const label = typeof node.key === 'string' ? JSON.stringify(node.key) + ': ' : ''
    const prefix = indent + label
    const suffix = comma ? ',' : ''
    const changeId = node.changeId ?? inherited
    const add = (part: string, text: string, masked = text) => {
      lines.push({ identity: node.id + part, number: lines.length + 1, text, masked, changeId })
    }
    const isArray = Array.isArray(node.value)
    const branch = isArray || isObject(node.value)
    if (!branch) {
      add(':value', prefix + jsonText(node.value) + suffix, prefix + '"***"' + suffix)
      return
    }
    const open = isArray ? '[' : '{'
    const close = isArray ? ']' : '}'
    if (!node.children.length) {
      add(':open', prefix + open + close + suffix)
      return
    }
    add(':open', prefix + open)
    node.children.forEach((child, index) => write(child, depth + 1, index < node.children.length - 1, changeId))
    add(':close', indent + close + suffix)
  }
  if (root) write(root, 0, false)
  return lines
}

export function formatJson(value: JsonValue, options: TreeOptions & { mask?: boolean } = {}): string {
  if (options.ignoreArrayOrder) {
    const tree = buildTree(value, options, () => 0)
    return jsonCells(tree).map(line => options.mask ? line.masked : line.text).join('\n')
  }
  const lines: string[] = []
  function write(item: JsonValue, indent: string, label: string, comma: string) {
    const prefix = indent + label
    if (Array.isArray(item)) {
      if (!item.length) { lines.push(prefix + '[]' + comma); return }
      lines.push(prefix + '[')
      item.forEach((child, index) => write(child, indent + '  ', '', index + 1 < item.length ? ',' : ''))
      lines.push(indent + ']' + comma)
    } else if (isObject(item)) {
      const keys = Object.keys(item)
      if (!keys.length) { lines.push(prefix + '{}' + comma); return }
      if (options.sortKeys) keys.sort(compareStrings)
      lines.push(prefix + '{')
      const inner = indent + '  '
      for (let index = 0; index < keys.length; index++) {
        const key = keys[index]
        write(item[key], inner, JSON.stringify(key) + ': ', index + 1 < keys.length ? ',' : '')
      }
      lines.push(indent + '}' + comma)
    } else {
      lines.push(prefix + (options.mask ? '"***"' : jsonText(item)) + comma)
    }
  }
  write(value, '', '', '')
  return lines.join('\n')
}

function rowKind(before: Slot<Cell>, after: Slot<Cell>): RowKind {
  if (!before) return 'added'
  if (!after) return 'removed'
  if (before.identity !== after.identity || before.changeId !== undefined || after.changeId !== undefined) return 'modified'
  return 'same'
}

function alignCells(before: Cell[], after: Cell[]): DiffRow[] {
  if (before.length === after.length && before.every((cell, index) => cell.identity === after[index].identity)) {
    return before.map((left, index) => ({ kind: rowKind(left, after[index]), before: left, after: after[index] }))
  }
  return align(before, after, cell => cell.identity, true)
    .map(([left, right]) => ({ kind: rowKind(left, right), before: left, after: right }))
}

function compareEnv(before: ReadonlyMap<string, string>, after: ReadonlyMap<string, string>, sortKeys: boolean,
  changes: Change[]): DiffRow[] {
  const changed = new Map<string, number>()
  const keys = [...new Set([...before.keys(), ...after.keys()])]
  if (sortKeys) keys.sort(compareStrings)
  for (const path of keys) {
    const a = before.get(path)
    const b = after.get(path)
    if (a === b) continue
    changed.set(path, changes.length)
    changes.push({ kind: a === undefined ? 'added' : b === undefined ? 'removed' : 'modified', path, before: a, after: b })
  }
  function cells(entries: ReadonlyMap<string, string>): Cell[] {
    const keys = [...entries.keys()]
    if (sortKeys) keys.sort(compareStrings)
    return keys.map((key, index) => {
      const id = changed.get(key)
      return {
        identity: key, number: index + 1, text: formatEnvEntry(key, entries.get(key) ?? ''),
        masked: key + '=***', changeId: id,
      }
    })
  }
  return alignCells(cells(before), cells(after))
}

function compareText(before: string, after: string, changes: Change[]): DiffRow[] {
  const lines = (value: string) => value === '' ? [] : value.replace(/\r\n?/g, '\n').split('\n')
  let leftLine = 0
  let rightLine = 0
  return align(lines(before), lines(after), value => value).map(([a, b]) => {
    const kind = a === undefined ? 'added' : b === undefined ? 'removed' : a === b ? 'same' : 'modified'
    const beforePath = a === undefined ? undefined : 'Line ' + ++leftLine
    const afterPath = b === undefined ? undefined : 'Line ' + ++rightLine
    const changeId = kind === 'same' ? undefined : changes.length
    if (kind !== 'same') {
      changes.push({ kind, path: afterPath ?? beforePath ?? 'Line 1', beforePath, afterPath, before: a, after: b })
    }
    function cell(text: Slot<string>, number: number): Slot<Cell> {
      return text === undefined ? undefined : { identity: text, text, number, masked: text ? '***' : '', changeId }
    }
    return { kind, before: cell(a, leftLine), after: cell(b, rightLine) }
  })
}

export function compareInputs({ before, after, mode = 'auto', sortKeys = true, ignoreArrayOrder = false }: CompareOptions,
  inputs = { before: parseInput(before, mode), after: parseInput(after, mode) }) {
  const a = inputs.before
  const b = inputs.after
  const changes: Change[] = []
  let rows: DiffRow[] = []
  let format: 'json' | 'env' | 'text' = 'text'
  if (a.kind !== 'error' && b.kind !== 'error') {
    if ((a.kind === 'json' || a.kind === 'empty') && (b.kind === 'json' || b.kind === 'empty')
      && (a.kind === 'json' || b.kind === 'json')) {
      format = 'json'
      let id = 0
      const options = { sortKeys, ignoreArrayOrder }
      function tree(input: Parsed): Slot<JsonNode> {
        return input.kind === 'json' ? buildTree(input.value, options, () => id++) : undefined
      }
      const left = tree(a)
      const right = tree(b)
      compareTrees(left, right, options, changes)
      rows = alignCells(jsonCells(left), jsonCells(right))
    } else if ((a.kind === 'env' || a.kind === 'empty') && (b.kind === 'env' || b.kind === 'empty')
      && (a.kind === 'env' || b.kind === 'env')) {
      format = 'env'
      rows = compareEnv(a.kind === 'env' ? a.value : new Map(), b.kind === 'env' ? b.value : new Map(), sortKeys, changes)
    } else {
      rows = compareText(before, after, changes)
    }
  }
  const stats = { added: 0, removed: 0, modified: 0 }
  for (const change of changes) stats[change.kind]++
  return { inputs, format, rows, changes, stats }
}
