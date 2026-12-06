import assert from 'node:assert/strict'
import test from 'node:test'
import { LosslessNumber } from 'lossless-json'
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

test('preserves numeric precision across quoted escapes, duplicate keys, and prototype keys', () => {
  const prefix = '{"id":"quoted \\"9007199254740999\\" and \\\\","n":2,'
  for (const [literal, expected] of [
    ['-0', -0], ['1.25e+2', 125], ['9007199254740991', Number.MAX_SAFE_INTEGER],
    ['9007199254740992', '9007199254740992'], ['-1.00000000000000001', '-1.00000000000000001'],
    ['2e999', '2e999'], ['5e-999', '5e-999'],
  ] as const) {
    const parsed = parseInput(prefix + '"n":' + literal + ',"__proto__":{"limit":0.5}}')
    if (parsed.kind !== 'json' || !parsed.value || typeof parsed.value !== 'object' || !('n' in parsed.value)) {
      assert.fail('Expected parsed object for ' + literal)
    }
    const { n } = parsed.value
    if (typeof expected === 'string') {
      assert.ok(n instanceof LosslessNumber)
      assert.equal(n.value, expected)
    } else {
      assert.equal(n, expected)
    }
    assert.ok(Object.hasOwn(parsed.value, '__proto__'))
    assert.equal(Object.getPrototypeOf(parsed.value), Object.prototype)
  }
})
