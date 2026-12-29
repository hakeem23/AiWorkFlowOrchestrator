import { readFile, readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import type { Reply } from '../fake-provider'
import { test, twoSteps } from './fixtures'

test('a failed step can go on with another model, and a stopped one can continue', async ({ fake, start }) => {
  const pc = await start()
  await twoSteps(pc)
  fake.answer = (body) => (body.model === 'gpt-oss:20b' ? { status: 400, message: 'prompt is too long' } : { text: `Text by ${body.model}` })
  await pc.run('SHOP-142')
  const box = pc.page.getByRole('region', { name: 'This run needs you' })
  await expect(box).toContainText('Write plan could not finish')
  await expect(box).toContainText('Ollama refused the request (error 400). It said: prompt is too long')
  await box.getByRole('button', { name: 'Use another model' }).click()
  await box.getByLabel('Model', { exact: true }).selectOption('qwen3')
  await expect(box.getByText('qwen3 has no low level. Pick one of these.')).toBeVisible()
  await pc.shot('10-failed')
  await box.getByRole('radio', { name: 'on' }).check({ force: true })
  fake.answer = () => ({ text: 'slow '.repeat(200), delay: 100 })
  await box.getByRole('button', { name: 'Try with this model' }).click()

  await expect(pc.page.locator('pre')).toContainText('slow')
  await pc.page.getByRole('button', { name: 'Stop run' }).click()
  await expect(box).toContainText('Stopped at Write plan')
  await expect(pc.facts).toContainText('Stopped')
  fake.answer = (body) => ({ text: `Text by ${body.model}` })
  await box.getByRole('button', { name: 'Continue' }).click()
  await expect(pc.facts).toContainText('Done')
  await expect(pc.page.locator('pre')).toHaveText('Text by qwen3\n')
  expect(fake.messages.at(-1).thinking).toEqual({ type: 'enabled', budget_tokens: 1024 })
  // The workflow itself keeps the model it had.
  await pc.page.getByRole('button', { name: 'Edit workflow' }).click()
  await pc.page.getByRole('button', { name: /^Write plan/ }).click()
  await expect(pc.page.getByLabel('Model', { exact: true })).toHaveValue('gpt-oss:20b')
})

test('edits are saved by themselves, also right before closing', async ({ start }) => {
  const pc = await start()
  const { page } = pc
  await twoSteps(pc)
  const folder = join(pc.data, 'workflows', 'jira-ticket')

  // A step in between passes its file on, and moving or deleting steps keeps the files linked.
  await page.getByRole('button', { name: 'Add a step after Analyze ticket' }).click()
  await page.keyboard.type('Check facts')
  await page.keyboard.press('Tab')
  await expect(page.getByLabel('What happens here')).toBeFocused()
  await page.getByRole('button', { name: /^Write plan/ }).click()
  await page.getByText('Files', { exact: false }).first().click()
  await expect(page.getByRole('checkbox', { name: 'analyze-ticket.md Analyze ticket' })).toBeChecked()
  await expect(page.getByRole('checkbox', { name: 'check-facts.md Check facts' })).toBeChecked()
  await page.getByRole('button', { name: 'Move up' }).click()
  await expect(page.getByRole('checkbox', { name: 'check-facts.md Check facts' })).toHaveCount(0)
  await page.getByRole('button', { name: /^Check facts/ }).click()
  await page.getByRole('button', { name: 'Delete step' }).click()

  // A name with a problem is explained and never saved.
  await page.getByRole('button', { name: /^Write plan/ }).click()
  await page.getByLabel('Writes').fill('../plan.md')
  await expect(page.getByText('A file name cannot contain')).toBeVisible()
  await page.getByLabel('Name', { exact: true }).click()
  for (let i = 0; i < 'Write plan'.length; i++) await page.keyboard.press('Backspace')
  await expect(page.getByText('Enter a name.')).toBeVisible()
  await page.keyboard.press('Tab')
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Write plan')
  await expect(page.getByRole('button', { name: /^Write plan/ })).toBeVisible()
  await page.getByLabel('Writes').fill('plan.md')
  await page.getByLabel('Instructions', { exact: true }).fill('اكتب خطة قصيرة.\nKeep it short.')
  await pc.shot('11-arabic')
  await pc.pressClose() // Less than 400 ms after the last key.

  const file = JSON.parse(await readFile(join(folder, 'workflow.json'), 'utf8'))
  expect(file.steps.map((s: { id: string; reads: string[]; writes: string }) => [s.id, s.reads, s.writes])).toEqual([
    ['analyze-ticket', ['start/input.md'], 'analyze-ticket.md'],
    ['write-plan', ['analyze-ticket/analyze-ticket.md'], 'plan.md']
  ])
  expect(await readFile(join(folder, 'steps', 'write-plan.md'), 'utf8')).toBe('اكتب خطة قصيرة.\nKeep it short.')
  expect((await readdir(join(folder, 'steps'))).sort()).toEqual(['analyze-ticket.md', 'write-plan.md'])

  await pc.open()
  await pc.page.getByRole('button', { name: /^Write plan/ }).click()
  await expect(pc.page.getByLabel('Instructions', { exact: true })).toHaveValue('اكتب خطة قصيرة.\nKeep it short.')
})

test('explains what is missing instead of starting', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  await pc.connectOllama()
  await pc.newWorkflow('Email replies')
  await pc.run()
  await expect(page.getByText('Add a step before you run. Press + above.')).toBeVisible()
  await page.getByRole('button', { name: 'Add a step at the start' }).click()
  await page.keyboard.type('Sort emails')
  await pc.run()
  await expect(page.getByRole('alert')).toContainText('Write instructions for this step.')
  await page.getByLabel('Instructions', { exact: true }).fill('Say hello.')
  await pc.go('Models')
  await page.getByLabel('Provider').selectOption('DeepSeek')
  await page.getByLabel('API key', { exact: true }).fill('fake-bad')
  await page.getByRole('button', { name: 'Add connection' }).click()
  await expect(page.getByRole('alert')).toContainText('DeepSeek did not accept the API key.')
  await page.getByLabel('Provider').selectOption({ label: 'Local model (Ollama)' })
  await page.getByLabel('Address').fill(fake.url)
  await page.getByRole('button', { name: 'Add connection' }).click()
  await expect(page.getByRole('alert')).toContainText('Ollama is already in the list.')
  await page.getByRole('button', { name: 'Test', exact: true }).click()
  await expect(page.getByText('Works', { exact: true })).toBeVisible()
  await pc.answer(false)
  await page.getByRole('button', { name: 'Remove Ollama' }).click()
  await page.waitForTimeout(300) // Nothing should change now, so there is nothing to wait for.
  await expect(page.getByText('3 models, 2 can use tools', { exact: true })).toBeVisible()
  await pc.go('Workflows')
  await pc.run() // No question to answer, so it starts right away.
  await expect(pc.facts).toContainText('Done')
  expect(fake.messages).toHaveLength(1)
  await pc.go('Workflows')
  await page.getByRole('button', { name: 'Start', exact: true }).click()
  await pc.answer(true)
  await pc.app.evaluate(({ shell }) => { shell.trashItem = async () => {} })
  await page.getByRole('button', { name: 'Delete workflow' }).click()
  await expect(page.getByText('Email replies is in the Recycle Bin.')).toBeVisible()
})

test('tells about a run that ended while another screen was open, and shows errors inside the dialog', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  await pc.connectOllama()
  await pc.newWorkflow('Email replies', 'Email')
  await pc.addStep('Sort emails', 'Ollama', 'gpt-oss:20b', 'low', 'Sort them.')

  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Run', exact: true }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toHaveText('Enter something for the first step to work with.')
  await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click()
  await pc.answer(true, join(pc.dir, 'no-such-folder', 'export.json'))
  await page.getByRole('button', { name: 'Export' }).click()
  await page.getByRole('button', { name: 'Save email-replies.json' }).click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('no-such-folder')
  await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()

  for (const [reply, note] of [[{ text: 'Sorted' }, 'Email replies is done.'], [{ status: 400 }, 'Email replies could not finish.']] as const) {
    let send: ((reply: Reply) => void) | undefined
    fake.answer = () => new Promise((done) => (send = done))
    await pc.go('Workflows')
    await pc.run('Hello')
    await expect.poll(() => send).toBeTruthy()
    await pc.go('Settings')
    send!(reply)
    await expect(page.getByText(note)).toBeVisible()
    await page.getByRole('button', { name: 'Show' }).click()
    await expect(page.getByRole('heading', { name: 'Email replies' })).toBeVisible()
  }
})

test('a broken screen can be loaded again', async ({ start }) => {
  const pc = await start()
  await pc.app.evaluate(({ BrowserWindow }) => {
    BrowserWindow.getAllWindows()[0]!.webContents.send('event', 'run', { workflowId: 'x', id: 'one' })
    BrowserWindow.getAllWindows()[0]!.webContents.send('event', 'run', { workflowId: 'x', id: 'two' })
  })
  await expect(pc.page.getByText('This window ran into a problem')).toBeVisible()
  await pc.page.getByRole('button', { name: 'Reload' }).click()
  await expect(pc.page.getByRole('navigation')).toBeVisible()
  pc.problems.length = 0 // The page reported the problem that this test made.
})

test('works in a small dark window, and with the keyboard', async ({ start }) => {
  const pc = await start()
  const { page } = pc
  await twoSteps(pc)
  await pc.smallAndDark()
  await pc.shot('12-small-dark')
  await pc.fits()
  // Tab goes through the diagram from top to bottom.
  await page.getByRole('button', { name: 'Start: Ticket' }).focus()
  const names: string[] = []
  for (let i = 0; i < 5; i++) {
    await page.keyboard.press('Tab')
    names.push(await page.evaluate(() => document.activeElement!.getAttribute('aria-label') ?? document.activeElement!.textContent!))
  }
  expect(names).toEqual([
    'Add a step at the start',
    expect.stringMatching(/^Analyze ticket/),
    'Add a step after Analyze ticket',
    expect.stringMatching(/^Write plan/),
    'Add a step after Write plan'
  ])
  await page.keyboard.press('Shift+Tab')
  await page.keyboard.press('Enter')
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Write plan')
  await pc.go('Settings')
  await pc.shot('13-settings-dark')
  await pc.fits()
  await pc.go('Tools')
  await pc.shot('14-tools-dark')
  await pc.fits()
  await pc.go('Models')
  await pc.fits()
})

test('on a Mac, the app speaks of macOS and not of Windows', async ({ start }) => {
  const { page, ...pc } = await start()
  await page.addInitScript(() => Object.defineProperty(navigator, 'userAgent', { value: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }))
  await page.reload()
  const go = (name: string): Promise<void> => page.getByRole('navigation').getByRole('button', { name }).click()
  await go('Settings')
  await expect(page.getByRole('checkbox', { name: 'Open at login' })).toBeVisible()
  for (const name of ['Models', 'Tools', 'Settings', 'Skills', 'Workflows']) {
    await go(name)
    await expect(page.getByText('Windows')).toHaveCount(0)
  }
  expect(pc.problems).toEqual([])
})
