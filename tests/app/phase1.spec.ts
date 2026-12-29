import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { test, twoSteps } from './fixtures'

const KEY = 'fake-secret-key-123456'

test('1. two providers work in a row, and the second reads the file of the first', async ({ fake, start }) => {
  const pc = await start()
  await pc.shot('01-first-start')
  await twoSteps(pc)
  await pc.shot('02-workflow')

  await pc.page.getByRole('button', { name: 'Preview full prompt' }).click()
  await expect(pc.page.getByRole('dialog')).toContainText('(The text of analyze-ticket.md goes here.)')
  await pc.shot('03-preview')
  await pc.page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()

  await pc.run('SHOP-142: the discount is applied twice')
  await expect(pc.facts).toContainText('Done')
  await expect(pc.page.locator('pre')).toHaveText('# Written by gpt-oss:20b\n')
  await pc.shot('04-run-done')

  const [first, second] = fake.messages
  expect(first.model).toBe('claude-opus-5-6')
  expect(JSON.stringify(first.messages)).toContain('SHOP-142: the discount is applied twice')
  expect(second.model).toBe('gpt-oss:20b')
  expect(second.messages[0].content).toContain('<file path="analyze-ticket/analyze-ticket.md">\n# Written by claude-opus-5-6\n</file>')
})

for (const how of ['closed', 'killed'] as const) {
  test(`2. a run goes on from the same place after the app was ${how}`, async ({ fake, start }) => {
    const pc = await start()
    await twoSteps(pc)
    // The second step never ends the first time.
    fake.answer = (body, n) => ({ text: `Answer ${n} by ${body.model}. ${'More text. '.repeat(n === 2 ? 400 : 1)}`, delay: n === 2 ? 100 : 0 })
    await pc.run('SHOP-142')
    await expect(pc.page.locator('pre')).toContainText('Answer 2 by gpt-oss:20b')
    await pc.shot(`05-running-${how}`)
    await (how === 'closed' ? pc.close() : pc.crash())
    expect(fake.messages).toHaveLength(2)

    await pc.open()
    await pc.go('Runs')
    await expect(pc.facts).toContainText('Done')
    await expect(pc.page.locator('pre')).toContainText('Answer 3 by gpt-oss:20b')
    expect(fake.messages.map((m) => m.model)).toEqual(['claude-opus-5-6', 'gpt-oss:20b', 'gpt-oss:20b'])
    await pc.page.getByRole('button', { name: 'analyze-ticket.md' }).click()
    await expect(pc.page.locator('pre')).toContainText('Answer 1 by claude-opus-5-6')
  })
}

test('3. an exported workflow works in a clean app after signing in, and the file has no key', async ({ start }) => {
  const mine = await start()
  await mine.connectClaudeCode()
  await mine.connectDeepSeek(KEY)
  await mine.shot('06-models')
  await mine.newWorkflow('Jira ticket', 'Ticket')
  await mine.addStep('Analyze ticket', 'Claude Code', 'Claude Opus 5.6', 'high', 'Explain what has to be done.')
  await mine.addStep('Write plan', 'DeepSeek', 'DeepSeek-V4-Pro', 'max', 'Write a plan from the analysis.')
  const file = join(mine.dir, 'jira-ticket.json')
  await mine.answer(true, file)
  await mine.page.getByRole('button', { name: 'Export' }).click()
  await mine.shot('07-export')
  await mine.page.getByRole('button', { name: 'Save jira-ticket.json' }).click()
  await expect(mine.page.getByText('Saved to')).toBeVisible()
  expect(await readFile(file, 'utf8')).not.toContain(KEY)
  expect(await mine.allFiles()).not.toContain(KEY)

  const clean = await start()
  await clean.answer(true, file)
  await clean.page.getByRole('button', { name: 'Import' }).click()
  await expect(clean.page.getByRole('dialog')).toContainText('Jira ticket 2 steps')
  await clean.shot('08-import')
  await clean.page.getByRole('dialog').getByRole('button', { name: 'Import' }).click()
  await expect(clean.page.getByText('Imported Jira ticket. 2 steps need a fix before you run.')).toBeVisible()
  await clean.page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(clean.page.getByText('Sign in to Claude Code on the Models screen first.')).toBeVisible()
  await clean.shot('09-needs-sign-in')

  await clean.go('Models')
  await clean.page.getByRole('button', { name: 'Check sign-in' }).click()
  await expect(clean.page.getByText('Works')).toHaveCount(1)
  await clean.page.getByLabel('API key for DeepSeek').fill(KEY)
  await clean.page.getByRole('button', { name: 'Save key' }).click()
  await expect(clean.page.getByText('Works')).toHaveCount(2)
  await clean.go('Workflows')
  await clean.run('SHOP-142')
  await expect(clean.facts).toContainText('Done')
  await expect(clean.page.locator('pre')).toHaveText('# Written by deepseek-v4-pro\n')
})
