import assert from 'node:assert/strict'
import test from 'node:test'
import { prepareComparison, type CompareRequest } from '../src/comparison.ts'
import { buildSearchIndex, indexRows, locateMatch } from '../src/search.ts'
import { prepareWorkerComparison } from '../src/worker-comparison.ts'

const options: CompareRequest = {
  before: '', after: '', mode: 'auto', sortKeys: true, ignoreArrayOrder: false, mask: false, format: false,
}

test('finds literal occurrences in row order, including repeated hits and gaps', () => {
  const rows = prepareComparison({ ...options, mode: 'text',
    before: 'keep\n[a.b] [A.B]\ntail', after: 'keep\n[a.b]\nadded\ntail' }).rows
  const index = indexRows(rows, false)
  const hits = index.find('[a.b]', false)
  assert.deepEqual(Array.from(hits, offset => locateMatch(index.starts, offset)), [
    { row: 1, side: 'before', column: 0 },
    { row: 1, side: 'before', column: 6 },
    { row: 1, side: 'after', column: 0 },
  ])
  assert.equal(index.find('[a.b]', true).length, 2)
  assert.equal(index.find('keepkeep', false).length, 0)
  assert.equal(index.find('', false).length, 0)
  assert.equal(index.find('tail', false).length, 2)
})

test('uses original UTF-16 columns when case folding changes string length', () => {
  const rows = prepareComparison({ ...options, mode: 'text', before: 'İ🤍 naïve', after: 'Été' }).rows
  const index = indexRows(rows, false)
  assert.deepEqual(locateMatch(index.starts, index.find('NAÏVE', false)[0]), { row: 0, side: 'before', column: 4 })
  assert.deepEqual(locateMatch(index.starts, index.find('été', false)[0]), { row: 0, side: 'after', column: 0 })
})

test('narrowing, backspacing and case changes keep match positions across blocks', () => {
  const index = buildSearchIndex(4097, row => ['left ' + row, row === 2048 ? 'aaab' : 'RIGHT ' + row])
  for (const row of [0, 1023, 1024, 3071, 4096]) {
    const hits = index.find('right ' + row, false)
    assert.deepEqual(locateMatch(index.starts, hits[0]), { row, side: 'after', column: 0 })
  }
  assert.equal(index.find('aa', false).length, 1)
  assert.deepEqual(locateMatch(index.starts, index.find('aab', false)[0]), { row: 2048, side: 'after', column: 1 })
  assert.equal(index.find('aabc', false).length, 0)
  assert.equal(index.find('aabcd', false).length, 0)
  assert.equal(index.find('right', true).length, 0)
  assert.equal(index.find('right', false).length, 4096)
  assert.equal(index.find('right 4', false).length, 208)
  assert.equal(index.find('right 4096', false).length, 1)
  assert.equal(index.find('right', false).length, 4096)
})

test('searches the same displayed text for aligned JSON, shifted arrays, env and text, including masking', () => {
  const object = (price: number) => JSON.stringify({ 'key.with[]': { price, list: ['secret', true, null] }, empty: {} })
  for (const [before, after] of [
    [object(10), object(11)],
    ['[1, "secret", 3]', '[0, 1, "secret", 3]'],
    ['TOKEN=secret\nSAME=ok', 'SAME=ok\nPRICE=11'],
    ['a\nsecret', 'b\nprice'],
  ]) {
    for (const mask of [false, true]) {
      const request = { ...options, before, after, mask }
      const actual = prepareWorkerComparison(request).searchIndex()
      const expected = indexRows(prepareComparison(request).rows, mask)
      assert.deepEqual(actual.starts, expected.starts)
      for (const query of ['price', '11', 'secret', '***', '[]', '": ', '{', 'null', '  ']) {
        assert.deepEqual(actual.find(query, false), expected.find(query, false))
      }
      assert.equal(actual.find('secret', false).length > 0, !mask)
    }
  }
})
