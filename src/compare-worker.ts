import { type WorkerRequest, type WorkerResponse } from './comparison.ts'
import { prepareWorkerComparison } from './worker-comparison.ts'

let result: ReturnType<typeof prepareWorkerComparison>

function send(message: WorkerResponse, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer })
}

self.addEventListener('message', (event: MessageEvent<WorkerRequest>) => {
  const message = event.data
  if (message.kind === 'compare') {
    result = prepareWorkerComparison(message.request)
    const { metadata, rows, changes } = result
    send({ kind: 'ready', metadata, rows, changes,
      initial: [result.page('rows', 0), result.page('changes', 0)] }, [metadata.jumpRows.buffer])
  } else if (message.kind === 'page') {
    send({ kind: 'page', page: result.page(message.list, message.start) })
  } else {
    send({ kind: 'copy', id: message.id, text: result.copy(message.includeValues, message.mask) })
  }
})
