import type { DiffRow } from './diff.ts'

// Keep offsets in the original UTF-16 text, including after a dotted capital I.
function foldCase(value: string) {
  return value.replaceAll('İ', 'I').toLowerCase().replaceAll('ς', 'σ')
}

interface Block {
  start: number
  text: string
  folded?: string
}

// Interleave the two sides in display order. Split only between rows so
// single-line searches never need to look across a block boundary.
export function buildSearchIndex(rowCount: number, read: (row: number) => [string, string]) {
  const starts = new Uint32Array(rowCount * 2 + 1)
  const blocks: Block[] = []
  const blockSize = 1024
  for (let start = 0; start < rowCount; start += blockSize) {
    const cells: string[] = []
    const end = Math.min(start + blockSize, rowCount)
    for (let row = start; row < end; row++) {
      const [before, after] = read(row)
      const index = row * 2
      cells.push(before, after)
      starts[index + 1] = starts[index] + before.length + 1
      starts[index + 2] = starts[index + 1] + after.length + 1
    }
    blocks.push({ start: starts[start * 2], text: cells.join('\n') })
  }
  let previous: { needle: string; matchCase: boolean; blocks: Block[] } | undefined

  function find(query: string, matchCase: boolean) {
    if (!query || query.includes('\n')) return new Uint32Array()
    const needle = matchCase ? query : foldCase(query)
    // Extending a query cannot add hits in blocks that already missed.
    const candidates = previous?.matchCase === matchCase && needle.startsWith(previous.needle) ? previous.blocks : blocks
    const matching: Block[] = []
    let hits = new Uint32Array(256)
    let length = 0
    for (const block of candidates) {
      const source = matchCase ? block.text : (block.folded ??= foldCase(block.text))
      let at = source.indexOf(needle)
      if (at < 0) continue
      matching.push(block)
      while (at >= 0) {
        if (length === hits.length) {
          const larger = new Uint32Array(length * 2)
          larger.set(hits)
          hits = larger
        }
        hits[length++] = block.start + at
        at = source.indexOf(needle, at + needle.length)
      }
    }
    previous = { needle, matchCase, blocks: matching }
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
