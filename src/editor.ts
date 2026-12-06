import { defaultKeymap, history, historyKeymap } from '@codemirror/commands'
import { Compartment, EditorState, Transaction } from '@codemirror/state'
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

export function payloadEditor({ parent, label, warning, hint, initialValue, onInput, normalizePaste }: EditorOptions) {
  const access = new Compartment()
  let lastValue = initialValue
  let masked = false
  function editability(readOnly: boolean) {
    return [
      EditorView.editable.of(!readOnly),
      EditorState.readOnly.of(readOnly),
      EditorView.contentAttributes.of(readOnly ? { 'aria-readonly': 'true', tabindex: '0' } : {}),
    ]
  }

  const view = new EditorView({
    doc: initialValue,
    parent,
    extensions: [
      access.of(editability(false)),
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
      keymap.of([...defaultKeymap, ...historyKeymap]),
      EditorView.clipboardInputFilter.of((value, state) => {
        const { from, to } = state.selection.main
        return from === 0 && to === state.doc.length ? normalizePaste(value) : value
      }),
      EditorView.updateListener.of(update => {
        if (!update.docChanged || update.transactions.every(transaction => transaction.annotation(Transaction.addToHistory) === false)) return
        lastValue = update.state.doc.toString()
        onInput(lastValue)
      }),
    ],
  })
  label.addEventListener('click', () => view.focus())

  return {
    set(value: string, readOnly: boolean, invalid: boolean) {
      if (value !== lastValue || readOnly !== masked) {
        view.dispatch({
          changes: value === lastValue ? undefined : { from: 0, to: view.state.doc.length, insert: value },
          effects: readOnly === masked ? undefined : access.reconfigure(editability(readOnly)),
          annotations: Transaction.addToHistory.of(false),
        })
        lastValue = value
        masked = readOnly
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
