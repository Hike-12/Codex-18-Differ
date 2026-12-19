import { expect, test } from '@playwright/test'

test('compares 10,000 and 100,000 JSON lines locally with bounded DOM', async ({ page, context }) => {
  test.setTimeout(60_000)
  const errors: string[] = []
  const requests: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()) })
  await context.grantPermissions(['clipboard-read', 'clipboard-write'])
  await page.addInitScript(() => {
    const NativeWorker = window.Worker
    window.Worker = class extends NativeWorker {
      constructor(url: string | URL, options?: WorkerOptions) {
        super(url, options)
        const root = document.documentElement
        root.dataset.workerCount = String(Number(root.dataset.workerCount ?? 0) + 1)
      }
    }
  })
  await page.goto('/')
  await page.evaluate(() => document.fonts.ready.then(() => undefined))
  page.on('request', request => { if (/^https?:/.test(request.url())) requests.push(request.url()) })
  await context.setOffline(true)
  await page.evaluate(() => {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) performance.measure('ui-task', { start: entry.startTime, duration: entry.duration })
    }).observe({ type: 'longtask' })
  })

  const stats = page.locator('#stats')
  const search = page.getByRole('searchbox', { name: 'Find in diff' })
  const counter = page.locator('#find-count')
  const active = page.locator('#diff mark.current')
  for (const size of [10_000, 100_000]) {
    for (const name of ['Before', 'After']) {
      await page.getByRole('textbox', { name, exact: true }).press('Control+a')
    }
    const { started, pasteTime } = await page.evaluate(count => {
      const make = (modified: boolean) =>
        '{\n' + Array.from({ length: count }, (_, index) => '  "field' + index + '": ' + (modified ? -1 : index)).join(',\n') + '\n}'
      const before = make(false)
      const after = make(true)
      const start = performance.now()
      for (const [id, value] of [['before', before], ['after', after]]) {
        const editor = document.querySelector<HTMLElement>('#' + id + ' .cm-content')
        if (!editor) throw new Error('Missing editor')
        editor.focus()
        const clipboardData = new DataTransfer()
        clipboardData.setData('text/plain', value)
        editor.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
      }
      return { started: start, pasteTime: Math.round(performance.now() - start) }
    }, size)
    if (size === 100_000) {
      await expect(page.locator('#compare-status')).toHaveText('Comparing…')
      await page.getByLabel('Show only changes').check()
    }
    await expect(stats).toContainText('~' + size + ' modified', { timeout: 20_000 })
    const elapsed = await page.evaluate(start => performance.now() - start, started)
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))))
    const longestTask = await page.evaluate(start => Math.max(0, ...performance.getEntriesByName('ui-task')
      .filter(entry => entry.startTime >= start).map(entry => entry.duration)), started)
    console.info(size + ' JSON fields compared and displayed in ' + Math.round(elapsed) + ' ms, paste '+ pasteTime + ' ms, longest UI task ' + longestTask + ' ms')
    expect(await page.locator('.diff-line').count()).toBeLessThan(100)
    expect(await page.locator('.cm-line').count()).toBeLessThan(150)
    expect(await page.locator('.path-item').count()).toBeLessThan(40)
    if (size === 10_000) {
      await search.fill('"field9999": -1')
      await expect(page.locator('#after-diff mark.current')).toHaveText('"field9999": -1')
      await page.getByRole('button', { name: 'Swap' }).click()
      await expect(page.locator('#before-diff mark.current')).toHaveText('"field9999": -1')
      await page.getByLabel('Mask secrets').check()
      await expect(search).toHaveValue('')
      await search.fill(': -1')
      await expect(counter).toHaveText('No matches')
      await expect(active).toHaveCount(0)
      await page.getByLabel('Mask secrets').uncheck()
      await expect(page.locator('#compare-status')).toBeEmpty()
      await expect(page.getByRole('textbox', { name: 'Before', exact: true })).not.toHaveAttribute('aria-readonly', 'true')
    }
  }

  await expect(page.locator('html')).toHaveAttribute('data-worker-count', '1')
  await search.fill('field')
  await expect(counter).toHaveText('1 / 200000')
  await search.press('Shift+Enter')
  await expect(counter).toHaveText('200000 / 200000')
  await expect(page.locator('#after-diff .diff-line:has(mark.current)')).toContainText('"field99999": -1')
  await expect(active).toBeInViewport()
  await search.press('Enter')
  await expect(page.locator('#before-diff .diff-line:has(mark.current)')).toContainText('"field0": 0')
  await search.evaluate(node => {
    if (!(node instanceof HTMLInputElement)) throw new Error('Missing search field')
    for (const query of ['f', 'fi', 'missing', 'FIELD88888', '"field91234": -1']) {
      node.value = query
      node.dispatchEvent(new Event('input', { bubbles: true }))
    }
  })
  await expect(counter).toHaveText('1 / 1')
  await expect(active).toHaveText('"field91234": -1')
  await expect(active).toBeInViewport()
  await expect(search).toBeFocused()
  await search.press('Escape')
  await expect(active).toHaveCount(0)
  await expect(page.locator('html')).toHaveAttribute('data-worker-count', '1')
  expect(await page.locator('.diff-line').count()).toBeLessThan(100)
  const first = page.locator('.path-item').first()
  await first.focus()
  await first.press('End')
  const last = page.locator('.path-item:focus')
  await expect(last).toContainText('field99999')
  await last.press('Enter')
  await expect(page.getByLabel('After diff', { exact: true }).locator('.chosen')).toContainText('"field99999": -1')
  await page.getByRole('button', { name: 'Copy Full Diff' }).click()
  await expect(page.locator('#copy-diff')).toHaveText('Copied')
  expect(await page.evaluate(async () => {
    const report = (await navigator.clipboard.readText()).replace(/\r\n/g, '\n')
    return report.startsWith('+0 added | -0 removed | ~100000 modified') &&
      report.endsWith('~ $.field99999\n  Before: 99999\n  After: -1')
  })).toBe(true)
  expect(requests).toEqual([])
  expect(errors).toEqual([])
})
