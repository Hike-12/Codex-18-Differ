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
  changes: number[]
}

export interface DiffRow {
  kind: RowKind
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
  changes: number[]
}

export function jsonPath(parent: string, key: PathSegment): string {
  if (typeof key === 'number') return parent + '[' + key + ']'
  return /^[A-Za-z_$][\w$]*$/.test(key) ? parent + '.' + key : parent + '[' + JSON.stringify(key) + ']'
}

function compareStrings(before: string, after: string): number {
  return before < after ? -1 : before > after ? 1 : 0
}

function numericKey(value: number | LosslessNumber): string {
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
    return { id: nextId(), path, key, value: current, children, changes: [] }
  }
  return build(value, '$')
}

function align<T>(before: T[], after: T[], equals: (a: T, b: T) => boolean): [Slot<T>, Slot<T>][] {
  const pairs: [Slot<T>, Slot<T>][] = []
  let removed: T[] = []
  let added: T[] = []

  function flush() {
    for (let i = 0; i < Math.max(removed.length, added.length); i++) {
      pairs.push([removed[i], added[i]])
    }
    removed = []
    added = []
  }

  let beforeIndex = 0
  let afterIndex = 0
  for (const part of diffArrays(before, after, { comparator: equals })) {
    if (part.removed) {
      removed = before.slice(beforeIndex, beforeIndex + part.count)
      beforeIndex += part.count
    } else if (part.added) {
      added = after.slice(afterIndex, afterIndex + part.count)
      afterIndex += part.count
    } else {
      flush()
      for (let i = 0; i < part.count; i++) pairs.push([before[beforeIndex++], after[afterIndex++]])
    }
  }
  flush()
  return pairs
}

function compareTrees(before: Slot<JsonNode>, after: Slot<JsonNode>, options: TreeOptions, changes: Change[]) {
  if (!before && !after) return
  if (before && after) {
    after.id = before.id
    if (Array.isArray(before.value) && Array.isArray(after.value)) {
      const tokens = new Map([...before.children, ...after.children].map(node => [
        node, fingerprint(node.value, options.ignoreArrayOrder ?? false),
      ]))
      for (const [left, right] of align(before.children, after.children,
        (a, b) => tokens.get(a) === tokens.get(b))) {
        compareTrees(left, right, options, changes)
      }
      return
    }
    if (isObject(before.value) && isObject(after.value)) {
      const left = new Map(before.children.map(node => [node.key, node]))
      const right = new Map(after.children.map(node => [node.key, node]))
      for (const name of new Set([...left.keys(), ...right.keys()])) {
        compareTrees(left.get(name), right.get(name), options, changes)
      }
      return
    }
    if (before.value === after.value) return
    if (isNumber(before.value) && isNumber(after.value) && numericKey(before.value) === numericKey(after.value)) return
  }
  const id = changes.length
  before?.changes.push(id)
  after?.changes.push(id)
  changes.push({
    kind: before && after ? 'modified' : after ? 'added' : 'removed',
    path: after?.path ?? before?.path ?? '$',
    beforePath: before?.path,
    afterPath: after?.path,
    before: before && stringify(before.value),
    after: after && stringify(after.value),
  })
}

function jsonCells(root: Slot<JsonNode>): Cell[] {
  const lines: Cell[] = []
  function write(node: JsonNode, depth: number, comma: boolean, inherited: number[]) {
    const indent = '  '.repeat(depth)
    const label = typeof node.key === 'string' ? JSON.stringify(node.key) + ': ' : ''
    const prefix = indent + label
    const suffix = comma ? ',' : ''
    const changes = node.changes.length ? node.changes : inherited
    const add = (part: string, text: string, masked = text) => {
      lines.push({ identity: node.id + part, number: lines.length + 1, text, masked, changes })
    }
    const isArray = Array.isArray(node.value)
    const branch = isArray || isObject(node.value)
    if (!branch) {
      add(':value', prefix + stringify(node.value) + suffix, prefix + '"***"' + suffix)
      return
    }
    const open = isArray ? '[' : '{'
    const close = isArray ? ']' : '}'
    if (!node.children.length) {
      add(':open', prefix + open + close + suffix)
      return
    }
    add(':open', prefix + open)
    node.children.forEach((child, index) => write(child, depth + 1, index < node.children.length - 1, changes))
    add(':close', indent + close + suffix)
  }
  if (root) write(root, 0, false, [])
  return lines
}

export function formatJson(value: JsonValue, options: TreeOptions & { mask?: boolean } = {}): string {
  const tree = buildTree(value, options, () => 0)
  return jsonCells(tree).map(line => options.mask ? line.masked : line.text).join('\n')
}

function rowKind(before: Slot<Cell>, after: Slot<Cell>): RowKind {
  if (!before) return 'added'
  if (!after) return 'removed'
  if (before.identity !== after.identity || before.changes.length || after.changes.length) return 'modified'
  return 'same'
}

function alignCells(before: Cell[], after: Cell[]): DiffRow[] {
  return align(before, after, (a, b) => a.identity === b.identity)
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
        masked: key + '=***', changes: id === undefined ? [] : [id],
      }
    })
  }
  return alignCells(cells(before), cells(after))
}

function compareText(before: string, after: string, changes: Change[]): DiffRow[] {
  const lines = (value: string) => value === '' ? [] : value.replace(/\r\n?/g, '\n').split('\n')
  let leftLine = 0
  let rightLine = 0
  return align(lines(before), lines(after), (a, b) => a === b).map(([a, b]) => {
    const kind = a === undefined ? 'added' : b === undefined ? 'removed' : a === b ? 'same' : 'modified'
    const beforePath = a === undefined ? undefined : 'Line ' + ++leftLine
    const afterPath = b === undefined ? undefined : 'Line ' + ++rightLine
    const ids = kind === 'same' ? [] : [changes.length]
    if (kind !== 'same') {
      changes.push({ kind, path: afterPath ?? beforePath ?? 'Line 1', beforePath, afterPath, before: a, after: b })
    }
    function cell(text: Slot<string>, number: number): Slot<Cell> {
      return text === undefined ? undefined : { identity: text, text, number, masked: text ? '***' : '', changes: ids }
    }
    return { kind, before: cell(a, leftLine), after: cell(b, rightLine) }
  })
}

export function compareInputs({ before, after, mode = 'auto', sortKeys = true, ignoreArrayOrder = false }: CompareOptions) {
  const inputs = { before: parseInput(before, mode), after: parseInput(after, mode) }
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
