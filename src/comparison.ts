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

function formatInput(raw: string, mode: Mode, sortKeys: boolean) {
  const parsed = parseInput(raw, mode)
  if (parsed.kind === 'json') return formatJson(parsed.value, { sortKeys })
  if (parsed.kind === 'env') return parsed.formatted
  return raw
}

function describe(parsed: Parsed) {
  return parsed.kind === 'error' ? parsed : { kind: parsed.kind }
}

function maskedInput(value: string, parsed: Parsed) {
  if (parsed.kind === 'json') return formatJson(parsed.value, { mask: true })
  if (parsed.kind === 'env') return [...parsed.value.keys()].map(key => key + '=***').join('\n')
  return value.replace(/[^\n]+/g, '***')
}

export function prepareComparison(request: CompareRequest) {
  const { mode, sortKeys, format, mask } = request
  const before = format ? formatInput(request.before, mode, sortKeys) : request.before
  const after = format ? formatInput(request.after, mode, sortKeys) : request.after
  const { inputs, rows, changes, stats, format: kind } = compareInputs({ ...request, before, after })
  const jumpRows = new Int32Array(changes.length).fill(-1)
  const widths = { before: 0, after: 0, maskedBefore: 0, maskedAfter: 0 }
  const unchanged: [number, number][] = []
  let run = -1
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    if (row.kind === 'same') {
      if (run < 0) run = index
    } else if (run >= 0) {
      unchanged.push([run, index])
      run = -1
    }
    for (const id of row.before?.changes ?? []) if (jumpRows[id] < 0) jumpRows[id] = index
    for (const id of row.after?.changes ?? []) if (jumpRows[id] < 0) jumpRows[id] = index
    widths.before = Math.max(widths.before, row.before?.text.length ?? 0)
    widths.after = Math.max(widths.after, row.after?.text.length ?? 0)
    widths.maskedBefore = Math.max(widths.maskedBefore, row.before?.masked.length ?? 0)
    widths.maskedAfter = Math.max(widths.maskedAfter, row.after?.masked.length ?? 0)
  }
  if (run >= 0) unchanged.push([run, rows.length])
  return {
    inputs: { before: describe(inputs.before), after: describe(inputs.after) },
    format: kind, rows, changes, stats, jumpRows, widths, unchanged,
    formatted: format ? { before, after } : undefined,
    masked: mask ? { before: maskedInput(before, inputs.before), after: maskedInput(after, inputs.after) } : undefined,
  }
}

export type Comparison = ReturnType<typeof prepareComparison>

export type CompareMessage =
  | { kind: 'start'; result: Comparison }
  | { kind: 'rows'; rows: Comparison['rows'] }
  | { kind: 'changes'; changes: Comparison['changes'] }
  | { kind: 'done' }
