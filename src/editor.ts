import { defaultKeymap, history, historyKeymap, isolateHistory, redo } from '@codemirror/commands'
import { Annotation, EditorState, Transaction } from '@codemirror/state'
import { EditorView, keymap, lineNumbers, placeholder } from '@codemirror/view'

interface EditorOptions {
  parent: HTMLElement
  label: HTMLElement
  warning: HTMLElement
  hint: string
  initialValue: string
  onInput: (value: string) => void
  normalizePaste: (value: string) => string
}

const fromWorkspace = Annotation.define<boolean>()

export function payloadEditor({ parent, label, warning, hint, initialValue, onInput, normalizePaste }: EditorOptions) {
  let lastValue = initialValue
  let unmasked: { state: EditorState; value: string } | undefined

  const extensions = [
    EditorState.tabSize.of(2),
    EditorView.contentAttributes.of({
      'aria-labelledby': label.id,
      'aria-describedby': warning.id,
      'aria-multiline': 'true',
      spellcheck: 'false',
      autocapitalize: 'off',
      autocomplete: 'off',
    }),
    lineNumbers(),
    placeholder(hint),
    history(),
    keymap.of([
      { key: 'Mod-Shift-z', run: redo, preventDefault: true },
      ...defaultKeymap,
      ...historyKeymap,
    ]),
    EditorView.clipboardInputFilter.of((value, state) => {
      const { from, to } = state.selection.main
      return from === 0 && to === state.doc.length ? normalizePaste(value) : value
    }),
    EditorView.updateListener.of(update => {
      if (!update.docChanged || update.transactions.every(transaction => transaction.annotation(fromWorkspace))) return
      lastValue = update.state.doc.toString()
      onInput(lastValue)
    }),
  ]

  const view = new EditorView({ doc: initialValue, parent, extensions })
  label.addEventListener('click', () => view.focus())

  return {
    set(value: string, readOnly: boolean, invalid: boolean) {
      if (readOnly && !unmasked) {
        unmasked = { state: view.state, value: lastValue }
        view.setState(EditorState.create({
          doc: value,
          extensions: [
            ...extensions,
            EditorView.editable.of(false),
            EditorState.readOnly.of(true),
            EditorView.contentAttributes.of({ 'aria-readonly': 'true', tabindex: '0' }),
          ],
        }))
        lastValue = value
      } else if (!readOnly && unmasked) {
        view.setState(unmasked.state)
        lastValue = unmasked.value
        unmasked = undefined
      }

      if (value !== lastValue) {
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: value },
          annotations: [fromWorkspace.of(true), readOnly ? Transaction.addToHistory.of(false) : isolateHistory.of('full')],
        })
        lastValue = value
      }
      view.contentDOM.setAttribute('aria-invalid', String(invalid))
    },
    get lineCount() {
      return lastValue ? view.state.doc.lines : 0
    },
    focus: () => view.focus(),
    resetScroll: () => view.scrollDOM.scrollTo(0, 0),
  }
}
