import type { DiffRow } from './diff.ts'

// Keep offsets in the original UTF-16 text, including after a dotted capital I.
function foldCase(value: string) {
  return value.replaceAll('İ', 'I').toLowerCase().replaceAll('ς', 'σ')
}

// Interleave the two sides in display order. Newlines keep single-line queries
// inside one cell and allow one native substring scan for the entire diff.
export function buildSearchIndex(rowCount: number, read: (row: number) => [string, string]) {
  const starts = new Uint32Array(rowCount * 2 + 1)
  // Flatten batches so joining a large payload doesn't retain every rendered line.
  const blocks: string[] = []
  const cells: string[] = []
  for (let row = 0; row < rowCount; row++) {
    const [before, after] = read(row)
    const index = row * 2
    cells.push(before, after)
    starts[index + 1] = starts[index] + before.length + 1
    starts[index + 2] = starts[index + 1] + after.length + 1
    if (cells.length === 2048) {
      blocks.push(cells.join('\n'))
      cells.length = 0
    }
  }
  if (cells.length) blocks.push(cells.join('\n'))
  const text = blocks.join('\n')
  let folded: string | undefined

  function find(query: string, matchCase: boolean) {
    if (!query || query.includes('\n')) return new Uint32Array()
    const needle = matchCase ? query : foldCase(query)
    const source = matchCase ? text : (folded ??= foldCase(text))
    let hits = new Uint32Array(256)
    let length = 0
    for (let at = source.indexOf(needle); at >= 0; at = source.indexOf(needle, at + needle.length)) {
      if (length === hits.length) {
        const larger = new Uint32Array(length * 2)
        larger.set(hits)
        hits = larger
      }
      hits[length++] = at
    }
    return hits.subarray(0, length)
  }
  return { starts, find }
}

export function indexRows(rows: DiffRow[], mask: boolean) {
  const field = mask ? 'masked' : 'text'
  return buildSearchIndex(rows.length, index => {
    const row = rows[index]
    return [row.before?.[field] ?? '', row.after?.[field] ?? '']
  })
}

export function lowerBound(offsets: Uint32Array, target: number) {
  let low = 0
  let high = offsets.length
  while (low < high) {
    const middle = (low + high) >>> 1
    if (offsets[middle] < target) low = middle + 1
    else high = middle
  }
  return low
}

export function locateMatch(starts: Uint32Array, offset: number): { row: number; side: 'before' | 'after'; column: number } {
  const cell = lowerBound(starts, offset + 1) - 1
  const side = cell % 2 === 0 ? 'before' : 'after'
  return { row: Math.floor(cell / 2), side, column: offset - starts[cell] }
}
