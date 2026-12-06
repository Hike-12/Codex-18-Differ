import { isSafeNumber, LosslessNumber, parse } from 'lossless-json'

export type JsonValue = null | boolean | number | LosslessNumber | string | JsonValue[] | { [key: string]: JsonValue }
export type Mode = 'auto' | 'json' | 'env' | 'text'
export type Format = Exclude<Mode, 'auto'>
export type Parsed =
  | { kind: 'empty' }
  | { kind: 'json'; value: JsonValue }
  | { kind: 'env'; value: ReadonlyMap<string, string>; formatted: string }
  | { kind: 'text'; value: string }
  | { kind: 'error'; format: 'json' | 'env'; line: number; message: string }

class ParseIssue extends Error {
  readonly offset: number

  constructor(offset: number, message: string) {
    super(message)
    this.offset = offset
  }
}

export function isObject(value: JsonValue | undefined): value is Record<string, JsonValue> {
  return typeof value === 'object' && value !== null && !Array.isArray(value) && !(value instanceof LosslessNumber)
}

function isJson(value: unknown): value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return true
  if (typeof value === 'number') return Number.isFinite(value)
  if (value instanceof LosslessNumber) return true
  if (Array.isArray(value)) return value.every(isJson)
  return typeof value === 'object' && Object.values(value).every(isJson)
}

function needsLosslessNumbers(source: string): boolean {
  // Short integers are exact. Most inputs can skip tokenization altogether.
  if (!/\d{16}|\d[.eE]/.test(source)) return false
  // Skip complete quoted strings, including escaped quotes. Only inspect numbers
  // with a fraction, exponent, or enough digits to exceed binary64 precision.
  const tokens = /"[^"\\]*(?:\\[\s\S][^"\\]*)*"|-?\d+(?:\.\d+(?:[eE][+-]?\d+)?|[eE][+-]?\d+)|-?\d{16,}/g
  let match: RegExpExecArray | null
  while ((match = tokens.exec(source)) !== null) {
    if (match[0][0] !== '"' && !isSafeNumber(match[0])) return true
  }
  return false
}

function readJson(source: string): JsonValue {
  try {
    if (!needsLosslessNumbers(source)) {
      try {
        // Native parsing already guarantees JSON types, and the numeric scan guarantees
        // finite values. A flat document cannot exceed the recursive traversal depth.
        const value = JSON.parse(source) as JsonValue
        const root = source.search(/\S/)
        if ((source.indexOf('{', root + 1) < 0 && source.indexOf('[', root + 1) < 0) || isJson(value)) return value
      } catch {
        // Use the existing parser for consistent offsets on malformed input.
      }
    }
    const result = parse(source, null, {
      parseNumber: text => (/^-?\d{1,15}$/.test(text) || isSafeNumber(text)) ? Number(text) : new LosslessNumber(text),
      onDuplicateKey: ({ newValue }) => newValue,
    })
    if (isJson(result)) return result
    throw new ParseIssue(0, 'Number outside the supported range or input too deeply nested')
  } catch (error) {
    if (error instanceof ParseIssue) throw error
    const position = error instanceof SyntaxError ? /position (\d+)/.exec(error.message) : null
    throw new ParseIssue(position ? Number(position[1]) : source.length, 'Invalid JSON')
  }
}

const escapes = new Map(Object.entries({
  a: '\x07', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t', v: '\v',
  '\\': '\\', "'": "'", '"': '"', '\n': '',
}))

function pythonString(token: string): string {
  return token.slice(1, -1).replace(/\\(?:x[\da-f]{2}|u[\da-f]{4}|U[\da-f]{8}|[0-7]{1,3}|[\s\S])/gi, (escape) => {
    const sequence = escape.slice(1)
    const named = escapes.get(sequence)
    if (named !== undefined) return named
    if (/^[0-7]+$/.test(sequence)) return String.fromCodePoint(parseInt(sequence, 8))
    if (sequence.length > 1) return String.fromCodePoint(parseInt(sequence.slice(1), 16))
    return escape
  })
}

function pythonJson(source: string): JsonValue {
  const token = /\s+|"(?:[^"\\\r\n]|\\[\s\S])*"|'(?:[^'\\\r\n]|\\[\s\S])*'|True\b|False\b|None\b|true\b|false\b|null\b|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|[{}\[\]:,]/y
  const parts: { text: string; offset: number; output: number }[] = []
  let size = 0
  while (token.lastIndex < source.length) {
    const offset = token.lastIndex
    const match = token.exec(source)
    if (!match) throw new ParseIssue(offset, 'Unexpected token')
    const raw = match[0]
    let text = raw
    if (raw[0] === "'" || raw[0] === '"') {
      try {
        text = JSON.stringify(pythonString(raw))
      } catch {
        throw new ParseIssue(offset, 'Invalid escape sequence')
      }
    }
    if (raw === 'True') text = 'true'
    if (raw === 'False') text = 'false'
    if (raw === 'None') text = 'null'
    if (raw === ',' && /^\s*[}\]]/.test(source.slice(token.lastIndex))) text = ' '
    parts.push({ text, offset, output: size })
    size += text.length
  }

  try {
    return readJson(parts.map(({ text }) => text).join(''))
  } catch (error) {
    if (!(error instanceof ParseIssue)) throw error
    const part = parts.findLast(({ output }) => output <= error.offset)
    const offset = error.offset >= size ? source.length : part?.offset ?? 0
    throw new ParseIssue(offset, error.message)
  }
}

function parseJson(source: string): JsonValue {
  const prefix = /^[^\r\n{[\]"']+:\s*(?=\{)/.exec(source)?.[0].length ?? 0
  const body = source.slice(prefix)
  try {
    const value = readJson(body)
    if (typeof value === 'string' && /^\s*[{[]/.test(value)) {
      try {
        return parseJson(value)
      } catch {
        return value
      }
    }
    return value
  } catch (nativeError) {
    if (!/^\s*[{[]/.test(body)) throw nativeError
    try {
      return pythonJson(body)
    } catch (error) {
      if (!(error instanceof ParseIssue)) throw error
      throw new ParseIssue(prefix + error.offset, error.message)
    }
  }
}

const envPrefix = /[ \t]*(?:export[ \t]+)?([\w.-]+)[ \t]*=[ \t]*/y
const envHint = /^[ \t]*(?:export[ \t]+)?[A-Za-z_][\w.-]*[ \t]*=/m

export function formatEnvEntry(key: string, value: string): string {
  return key + '=' + (/[\s#"\\'\x60]/.test(value) ? JSON.stringify(value) : value)
}

function parseEnv(source: string) {
  const entries = new Map<string, string>()
  const formatted: string[] = []
  let formattedThrough = 0
  const ignored = /[ \t]*(?:#[^\r\n]*)?(?:\r?\n|$)/y
  const endOfLine = /[^\r\n]*/y
  const afterQuote = /[ \t]*(?:#[^\r\n]*)?(?=\r?\n|$)/y
  const assignment = new RegExp(envPrefix.source, 'y')
  let offset = 0

  while (offset < source.length) {
    ignored.lastIndex = offset
    if (ignored.exec(source)) {
      offset = ignored.lastIndex
      continue
    }

    assignment.lastIndex = offset
    const entry = assignment.exec(source)
    if (!entry) throw new ParseIssue(offset, 'Expected a KEY=VALUE assignment')
    const key = entry[1]
    formatted.push(source.slice(formattedThrough, offset))
    formatted.push((/^export[ \t]/.test(entry[0].trimStart()) ? 'export ' : '') + key + '=')
    offset = assignment.lastIndex
    formattedThrough = offset
    const quote = source[offset]
    if (quote === '"' || quote === "'" || quote === '\x60') {
      const start = offset++
      const contentStart = offset
      while (offset < source.length && source[offset] !== quote) {
        if (quote === '"' && source[offset] === '\\') offset++
        offset++
      }
      if (offset >= source.length) throw new ParseIssue(start, 'Unclosed quoted value')
      const value = source.slice(contentStart, offset)
      entries.set(key, quote === '"' ? pythonString('"' + value + '"') : value)
      afterQuote.lastIndex = offset + 1
      if (!afterQuote.exec(source)) throw new ParseIssue(offset + 1, 'Unexpected content after quoted value')
      offset = afterQuote.lastIndex
    } else {
      endOfLine.lastIndex = offset
      const value = endOfLine.exec(source)?.[0] ?? ''
      entries.set(key, value.split('#', 1)[0].trimEnd())
      offset = endOfLine.lastIndex
    }
  }
  return { value: entries, formatted: formatted.join('') + source.slice(formattedThrough) }
}

export function parseInput(raw: string, mode: Mode = 'auto'): Parsed {
  const source = raw.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!source.length || (mode !== 'text' && !source.trim())) return { kind: 'empty' }
  const leading = source.trimStart()
  let format: Format = mode === 'auto' ? 'text' : mode

  if (mode === 'auto') {
    const jsonHint = /^\s*(?:\{|"(?:\\.|[^"\\])*"|true\b|false\b|null\b|-?\d)|^[^\r\n{[\]"']+:\s*\{/s
    const arrayHint = /^\[\s*(?:["'{[\]\d-]|true\b|false\b|null\b|True\b|False\b|None\b|$)/
    if (jsonHint.test(leading) || arrayHint.test(leading)) {
      try {
        return { kind: 'json', value: parseJson(source) }
      } catch {
        if (/^[{["]|^[^\r\n{[\]"']+:\s*\{/.test(leading)) format = 'json'
      }
    }
    if (format === 'text' && envHint.test(source)) format = 'env'
  }

  if (format === 'text') return { kind: 'text', value: source }
  try {
    if (format === 'json') return { kind: 'json', value: parseJson(source) }
    return { kind: 'env', ...parseEnv(source) }
  } catch (error) {
    const offset = error instanceof ParseIssue ? error.offset : 0
    const message = error instanceof ParseIssue ? error.message : 'Input is too deeply nested'
    return { kind: 'error', format, line: source.slice(0, offset).split('\n').length, message }
  }
}
