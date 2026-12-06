import assert from 'node:assert/strict'
import test from 'node:test'
import { copyText, pageSize, prepareComparison, type CompareRequest } from '../src/comparison.ts'
import { type DiffRow } from '../src/diff.ts'
import { prepareWorkerComparison } from '../src/worker-comparison.ts'

// Alignment identities are private. Their equality across the row determines highlighting.
function displayRow(row: DiffRow) {
  function cell(value: DiffRow['before']) {
    return value && [value.number, value.text, value.masked, value.changeId]
  }
  return [row.kind, row.beforeKind, row.afterKind, row.before?.identity === row.after?.identity,
    cell(row.before), cell(row.after)]
}

function checkWorker(request: CompareRequest) {
  const actual = prepareWorkerComparison(request)
  const { rows, changes, ...metadata } = prepareComparison(request)
  assert.equal(metadata.format, 'json')
  assert.deepEqual(actual.metadata, metadata)
  assert.equal(actual.rows, rows.length)
  assert.equal(actual.changes, changes.length)

  // Request the end first, as happens when jumping directly to the last change.
  for (let start = Math.floor(rows.length / pageSize) * pageSize; start >= 0; start -= pageSize) {
    const page = actual.page('rows', start)
    assert.equal(page.start, start)
    assert.equal(page.list, 'rows')
    assert.deepEqual((page.items as DiffRow[]).map(displayRow), rows.slice(start, start + pageSize).map(displayRow))
  }
  for (let start = Math.floor(changes.length / pageSize) * pageSize; start >= 0; start -= pageSize) {
    assert.deepEqual(actual.page('changes', start), { list: 'changes', start, items: changes.slice(start, start + pageSize) })
  }
  for (const includeValues of [false, true]) {
    for (const mask of [false, true]) {
      assert.equal(actual.copy(includeValues, mask), copyText(changes, metadata.stats, includeValues, mask))
    }
  }
  return actual
}

function document(after: boolean, lateArray = false) {
  const members = Array.from({ length: pageSize * 3 }, (_, i) =>
    '"k' + i + '":' + (after && i % 3 ? -i : i))
  const special = {
    '': after,
    'dotted.key': { 'quote"\\\n': after ? 'new'.repeat(80) : 'old', empty: {} },
    ['__proto__']: { constructor: after ? null : 'old' },
  }
  // These compare equal, but both the displayed text and its width are side-specific.
  members.push('"equivalent":' + (after ? '10e-401' : '1e-400'), '"nested":' + JSON.stringify(special))
  if (lateArray) members.push('"zzArray":' + (after ? '[2,1,3]' : '[1,2]'))
  return '{' + members.join(',') + '}'
}

const options: CompareRequest = { before: document(false), after: document(true), mode: 'json',
  sortKeys: true, ignoreArrayOrder: false, mask: false, format: false }

test('indexed worker pages, jump rows, widths, unchanged runs and copy match the full comparison', () => {
  assert.ok(checkWorker(options).changes > pageSize)
  checkWorker({ ...options, sortKeys: false })
})

test('a late array falls back to the general comparison without retaining partial rows or changes', () => {
  checkWorker({ ...options, before: document(false, true), after: document(true, true), ignoreArrayOrder: true })
})

test('aligned arrays preserve nested paths, leaf masks and both numeric spellings when formatting', () => {
  const before = '[{"z":[1e-400],"a":true},[],{"a.b":[0,"old"]}]'
  const after = '[{"a":false,"z":[10e-401]},[],{"a.b":[0,"new"]}]'
  for (const format of [false, true]) {
    for (const mask of [false, true]) {
      const actual = checkWorker({ ...options, before, after, format, mask })
      assert.equal(actual.copy(false, false), '$[0].a\n$[2]["a.b"][1]')
      if (mask) assert.ok(actual.metadata.masked?.after.includes('"***"'))
      if (format) assert.ok(actual.metadata.formatted?.after.includes('10e-401'))
    }
  }
})

test('equal-length shifted arrays align matching members at different source indexes', () => {
  const actual = checkWorker({ ...options, before: '[1,2,2,3,4]', after: '[2,2,3,4,5]', mask: true, format: true })
  assert.deepEqual(actual.metadata.stats, { added: 1, removed: 1, modified: 0 })
})
