import assert from 'node:assert/strict'
import test from 'node:test'
import { compareInputs, formatJson } from '../src/diff.ts'
import { prepareComparison } from '../src/comparison.ts'
import { parseInput } from '../src/parser.ts'

test('alphabetizes keys at every depth, including objects inside arrays', () => {
  const before = '{"z":0,"a":[{"z":1,"a":{"c":0,"b":2}}]}'
  const after = '{"a":[{"a":{"b":2,"c":0},"z":1}],"z":0}'
  const parsed = parseInput(before)
  if (parsed.kind !== 'json') assert.fail('Expected JSON')
  const formatted = formatJson(parsed.value, { sortKeys: true })
  assert.equal(formatted.replace(/\s/g, ''), after)
  assert.ok(compareInputs({ before, after }).rows.every(row => row.kind === 'same'))
  assert.ok(compareInputs({ before, after, sortKeys: false }).rows.some(row => row.kind !== 'same'))
})

test('sorted formatting preserves numeric key order in the masked editor and copied values', () => {
  const result = prepareComparison({
    before: '{"payload":{"z":true,"10":9223372036854775807,"2":"secret","a":[]}}',
    after: '{"payload":null}', mode: 'auto', sortKeys: true, ignoreArrayOrder: false, mask: true, format: true,
  })
  assert.equal(result.formatted?.before, '{\n  "payload": {\n    "10": 9223372036854775807,\n    "2": "secret",\n    "a": [],\n    "z": true\n  }\n}')
  assert.equal(result.masked?.before, '{\n  "payload": {\n    "2": "***",\n    "10": "***",\n    "a": [],\n    "z": "***"\n  }\n}')
  assert.equal(result.changes[0].before, '{"2":"secret","10":9223372036854775807,"a":[],"z":true}')
})


test('.env ignores comments and compares decoded quoted values by exact key', () => {
  const before = '# production\nexport TOKEN="old#value" # comment\nKEEP="line\\nline"\nLEGACY=1'
  const after = "KEEP='line\nline'\nTOKEN=new\nREGION=us"
  const result = compareInputs({ before, after })
  assert.equal(result.format, 'env')
  assert.deepEqual(result.stats, { added: 1, removed: 1, modified: 1 })
  assert.deepEqual(result.changes.map(({ path, before, after }) => [path, before, after]), [
    ['LEGACY', '1', undefined],
    ['REGION', undefined, 'us'],
    ['TOKEN', 'old#value', 'new'],
  ])
})

test('changed JSONPaths escape keys and track source indexes on both sides', () => {
  const before = '{"data":{"a.b":[{"amount":100},{"amount":120}],"old":true}}'
  const after = '{"data":{"a.b":[{"amount":100},{"amount":145}],"new":false}}'
  const result = compareInputs({ before, after })
  assert.deepEqual(result.stats, { added: 1, removed: 1, modified: 1 })
  const change = result.changes.find(item => item.kind === 'modified')
  assert.equal(change?.path, '$.data["a.b"][1].amount')
  assert.equal(change?.before, '120')
  assert.equal(change?.after, '145')
  assert.ok(result.rows.some(row => row.before?.text.includes('120') && row.after?.text.includes('145')))

  const array = compareInputs({ before: '[{"id":2},{"id":1}]', after: '[{"id":1},{"id":3}]', ignoreArrayOrder: true })
  assert.equal(array.changes[0].beforePath, '$[0].id')
  assert.equal(array.changes[0].afterPath, '$[1].id')
})

test('keeps duplicate array values and ignores reordering only when requested', () => {
  const before = '[1,2,1]'
  const after = '[1,1,2]'
  assert.ok(compareInputs({ before, after }).changes.length)
  assert.deepEqual(compareInputs({ before, after, ignoreArrayOrder: true }).changes, [])
  assert.equal(compareInputs({ before, after: '[1,2]', ignoreArrayOrder: true }).stats.removed, 1)
})

test('compares large integer IDs without rounding', () => {
  const result = compareInputs({ before: '{"id":9223372036854775806}', after: '{"id":9223372036854775807}' })
  assert.equal(result.stats.modified, 1)
  assert.equal(result.changes[0].before, '9223372036854775806')
  assert.equal(result.changes[0].after, '9223372036854775807')
})

test('keeps exact values and matching anchors in large high-churn arrays', () => {
  const before = Array.from({ length: 4_001 }, (_, index) => index)
  const after = before.map(index => index === 2_000 ? index : -index - 1)
  const result = compareInputs({ before: JSON.stringify(before), after: JSON.stringify(after) })
  assert.deepEqual(result.stats, { added: 0, removed: 0, modified: 4_000 })
  assert.ok(!result.changes.some(change => change.path === '$[2000]'))
  assert.equal(result.changes.at(-1)?.after, '-4001')
})
