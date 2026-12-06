import { prepareComparison, type CompareRequest, type CompareMessage } from './comparison.ts'

function send(message: CompareMessage, transfer: Transferable[] = []) {
  self.postMessage(message, { transfer })
}

self.addEventListener('message', (event: MessageEvent<CompareRequest>) => {
  const { rows, changes, ...result } = prepareComparison(event.data)
  send({ kind: 'start', result: { ...result, rows: [], changes: [] } }, [result.jumpRows.buffer])
  const chunkSize = 2_048
  for (let index = 0; index < rows.length; index += chunkSize) {
    send({ kind: 'rows', rows: rows.slice(index, index + chunkSize) })
  }
  for (let index = 0; index < changes.length; index += chunkSize) {
    send({ kind: 'changes', changes: changes.slice(index, index + chunkSize) })
  }
  send({ kind: 'done' })
})
