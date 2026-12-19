import { pageSize, prepareEditors, type Page, type WorkerRequest, type WorkerResponse } from './comparison.ts'
import { prepareWorkerComparison } from './worker-comparison.ts'
import { locateMatch } from './search.ts'
import { parseInput, type Mode, type Parsed } from './parser.ts'

let generation: number
let parsed = new Map<string, Parsed>()
let mode: Mode | undefined
let result: ReturnType<typeof prepareWorkerComparison>
let search: ReturnType<typeof result.searchIndex> | undefined

function send(message: WorkerResponse, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer })
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.kind === 'compare') {
    search = undefined
    const { request } = message
    if (mode !== request.mode) parsed.clear()
    mode = request.mode
    const next = new Map<string, Parsed>()
    const editors = prepareEditors(request, raw => {
      const value = next.get(raw) ?? parsed.get(raw) ?? parseInput(raw, request.mode)
      next.set(raw, value)
      return value
    })
    // Keep only the active editor contents, including the output of Format.
    parsed = new Map([[editors.before, editors.inputs.before], [editors.after, editors.inputs.after]])
    generation = message.generation
    result = prepareWorkerComparison(request, editors)
    const { metadata, rows, changes } = result
    send({ kind: 'ready', generation, metadata, rows, changes,
      initial: [result.page('rows', 0), result.page('changes', 0)] }, [metadata.jumpRows.buffer])
  } else if (message.generation !== generation) {
    return
  } else if (message.kind === 'page') {
    send({ kind: 'page', generation, page: result.page(message.list, message.start) })
  } else if (message.kind === 'search') {
    if (!search) {
      search = result.searchIndex()
      send({ kind: 'search-index', generation, starts: search.starts })
    }
    if (message.query) {
      const offsets = search.find(message.query, message.matchCase)
      // Send the first viewport with the result to avoid painting an empty
      // pane and waiting for a second round trip on distant matches.
      const pages: Page[] = []
      if (offsets.length) {
        const { row } = locateMatch(search.starts, offsets[0])
        const first = Math.floor(Math.max(0, row - 24) / pageSize) * pageSize
        for (let start = first; start < result.rows && start <= row + 24; start += pageSize) {
          if (!message.cached.includes(start)) pages.push(result.page('rows', start))
        }
      }
      send({ kind: 'matches', generation, id: message.id, offsets, pages }, [offsets.buffer])
    }
  } else {
    send({ kind: 'copy', generation, id: message.id, text: result.copy(message.includeValues, message.mask) })
  }
})
