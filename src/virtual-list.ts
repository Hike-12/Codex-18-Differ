export function virtualList(viewport: HTMLElement, rowSize: number, renderRow: (index: number) => HTMLElement) {
  const content = document.createElement('div')
  let count = 0
  let start = -1
  let end = -1
  const buffer = 6

  function paint(force = false) {
    const visible = Math.floor(viewport.scrollTop / rowSize)
    const first = Math.max(0, visible - buffer)
    const last = Math.min(count, visible + Math.ceil(viewport.clientHeight / rowSize) + buffer + 1)
    if (!force && first === start && last === end) return
    start = first
    end = last
    const focused = content.contains(document.activeElement) ? document.activeElement : null
    const fragment = document.createDocumentFragment()
    let nextFocus: HTMLElement | undefined
    for (let index = first; index < last; index++) {
      const row = renderRow(index)
      row.dataset.virtualIndex = String(index)
      if (focused instanceof HTMLElement && focused.dataset.virtualIndex === String(index)) nextFocus = row
      fragment.append(row)
    }
    content.style.paddingBlockStart = first * rowSize + 'px'
    content.style.paddingBlockEnd = (count - last) * rowSize + 'px'
    content.replaceChildren(fragment)
    nextFocus?.focus({ preventScroll: true })
  }

  viewport.addEventListener('scroll', () => paint())
  new ResizeObserver(() => paint()).observe(viewport)

  return {
    show(size: number, width = '') {
      count = size
      content.style.minWidth = width
      if (viewport.firstChild !== content) viewport.replaceChildren(content)
      const maxScroll = Math.max(0, count * rowSize - viewport.clientHeight)
      if (viewport.scrollTop > maxScroll) viewport.scrollTop = maxScroll
      paint(true)
    },
    clear(message?: HTMLElement) {
      count = 0
      if (message) viewport.replaceChildren(message)
      else viewport.replaceChildren()
    },
    reveal(index: number, center = false) {
      const top = index * rowSize
      if (center) viewport.scrollTop = top - Math.max(0, (viewport.clientHeight - rowSize) / 2)
      else if (top < viewport.scrollTop) viewport.scrollTop = top
      else if (top + rowSize > viewport.scrollTop + viewport.clientHeight) {
        viewport.scrollTop = top + rowSize - viewport.clientHeight
      }
      paint(true)
    },
  }
}
