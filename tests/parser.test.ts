import assert from 'node:assert/strict'
import test from 'node:test'
import { parseInput } from '../src/parser.ts'

test('auto parses a Python log dict without altering words inside strings', () => {
  assert.deepEqual(parseInput("INFO Response: {'status': True, 'count': None, 'nested': [{'label': 'True\\'s'}]}"), {
    kind: 'json',
    value: { status: true, count: null, nested: [{ label: "True's" }] },
  })
})


test('decodes an escaped JSON object and pinpoints malformed input', () => {
  assert.deepEqual(parseInput('"{\\"a\\":1}"'), { kind: 'json', value: { a: 1 } })
  const invalid = parseInput('{\n  "a":\n}')
  assert.equal(invalid.kind, 'error')
  if (invalid.kind === 'error') assert.equal(invalid.line, 3)
  assert.deepEqual(parseInput('[INFO] Started'), { kind: 'text', value: '[INFO] Started' })
})
