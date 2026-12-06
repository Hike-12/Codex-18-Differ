import { prepareComparison, pageSize, copyText, type ListName, type Comparison, type WorkerRequest, type WorkerResponse } from './comparison.ts'

let result: Comparison
function page(list: ListName, start: number) {
  return { list, start, items: result[list].slice(start, start + pageSize) }
}
function send(message: WorkerResponse, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer })
}
self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.kind === 'compare') {
    result = prepareComparison(message.request)
    const { rows, changes, ...metadata } = result
    send({ kind: 'ready', metadata, rows: rows.length, changes: changes.length,
      initial: [page('rows', 0), page('changes', 0)] }, [metadata.jumpRows.buffer])
  } else if (message.kind === 'page') {
    send({ kind: 'page', page: page(message.list, message.start) })
  } else {
    send({ kind: 'copy', id: message.id, text: copyText(result.changes, result.stats, message.includeValues, message.mask) })
  }
})
