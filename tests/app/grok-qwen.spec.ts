import { join } from 'node:path'
import { expect } from '@playwright/test'
import { realGrok, signInAsPerson } from '../fake-grok'
import { git, shop, test } from './fixtures'

test('Grok and Qwen work with an API key, and Qwen only in the region of the key', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  const add = page.getByRole('button', { name: 'Add connection' })
  const provider = page.getByLabel('Provider')
  await pc.redirect('https://api.x.ai/v1', { base: `${fake.url}/grok` })
  await pc.redirect('https://dashscope-us.aliyuncs.com', { base: `${fake.url}/qwen` })
  await pc.go('Models')
  await provider.selectOption('Grok')
  await page.getByLabel('API key').fill('xai-fake-key-1')
  await add.click()
  await expect(page.getByText(/^Grok API is connected, with \d+ models\.$/)).toBeVisible()

  await provider.selectOption('Qwen')
  await page.getByLabel('Region').selectOption('US (Virginia)')
  await page.getByLabel('API key').fill('sk-sp-fake-key-1')
  await add.click()
  await expect(page.getByText('This key belongs to a Coding Plan or Token Plan.', { exact: false })).toBeVisible()
  await pc.fits()
  await pc.shot('70-qwen-plan-key')
  await page.getByLabel('API key').fill('sk-fake-key-1')
  await add.click()
  await expect(page.getByText(/^Qwen is connected, with \d+ models\.$/)).toBeVisible()
  await expect(page.locator('.item', { hasText: 'Qwen' })).toContainText('US (Virginia)')
  await pc.shot('71-grok-and-qwen')

  await pc.newWorkflow('Two more')
  await pc.addStep('Ask Grok', 'Grok API', 'Grok 4.7', 'low', 'Give your opinion.')
  await pc.addStep('Ask Qwen', 'Qwen', 'Qwen4 Max', 'high', 'Say it shorter.')
  await pc.shot('72-qwen-step')
  await pc.run()
  await expect(pc.facts).toContainText('Done')
  await expect(page.locator('pre')).toHaveText('# Written by qwen4-max\n')
  expect(fake.messages.map((m) => m.model)).toEqual(['grok-4.7', 'qwen4-max'])
  expect(await pc.allFiles()).not.toMatch(/xai-fake-key|sk-fake-key/)
})

test('a Grok plan works through Grok Build, and removing it deletes its sign-in', async ({ fake, start }) => {
  test.skip(!realGrok, 'Grok Build is not installed')
  const pc = await start()
  const { page } = pc
  const project = shop(pc)
  const said = join(pc.dir, 'said.txt')
  const waiting = page.getByText('Finish signing in in your browser.')
  await pc.go('Models')
  await page.getByLabel('Provider').selectOption('Grok')
  await page.getByLabel('How to sign in').selectOption('My Grok or X plan, through Grok Build')
  await pc.shot('73-grok-plan')
  // This person closes the page again.
  await page.getByRole('button', { name: 'Add connection' }).click()
  await expect(waiting).toBeVisible()
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(waiting).toHaveCount(0)
  await expect(page.locator('.item')).toHaveCount(0)

  await Promise.all([page.getByRole('button', { name: 'Add connection' }).click(), signInAsPerson(said)])
  await expect(page.getByText(/^Grok Build is connected, with \d+ models\.$/)).toBeVisible({ timeout: 15_000 })
  await expect(page.locator('.item')).toContainText('Grok account')
  await pc.fits()
  await pc.shot('74-grok-connected')

  await pc.newWorkflow('Fix the price')
  await pc.answer(true, project)
  await page.getByRole('button', { name: 'Pick folder' }).click()
  await pc.addStep('Fix it', 'Grok Build', 'Grok 4.7', 'high', 'Remove the second discount.')
  await page.getByText('Tools none').click()
  for (const tool of ['Read files', 'Edit files', 'Run commands']) await page.getByLabel('Add a tool').selectOption(tool)
  await page.getByLabel('Rule for Project folder: Edit files').selectOption('Ask me')
  const line = 'module.exports = (price, code) => price * (code ? 0.8 : 1)'
  const uses = (name: string, input: object) => ({ tools: [{ name: 'use_tool', input: { tool_name: `app__${name}`, tool_input: input } }] })
  const work = [
    uses('read_project_file', { path: 'price.js' }),
    uses('edit_project_file', { path: 'price.js', find: `${line} * (code ? 0.8 : 1)`, replace: line }),
    uses('run_command', { command: 'node -p "require(\'./price.js\')(10, 1)"' }),
    { text: 'The discount is taken once now.' }
  ]
  let n = 0
  fake.answer = () => work[n++]!
  await pc.run()
  const card = page.getByRole('region', { name: 'This run needs you' })
  await expect(card.getByText('Project folder: Edit file')).toBeVisible({ timeout: 15_000 })
  await expect(card).toContainText('price.js')
  await pc.shot('75-grok-edit')
  await card.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(card.getByText('Project folder: Run command')).toBeVisible()
  await expect(card).toContainText('node -p')
  await card.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(pc.facts).toContainText('Done')
  await expect(page.locator('pre')).toHaveText('The discount is taken once now.\n')
  expect(JSON.stringify(fake.messages.at(-1))).toContain('8')
  const branch = (await page.getByRole('region', { name: 'Code', exact: true }).locator('.file').textContent())!
  expect(git(project, 'show', `${branch}:price.js`)).toBe(line)
  expect(git(project, 'status', '--porcelain')).toBe('?? notes.txt')

  await pc.go('Models')
  await pc.smallAndDark()
  await pc.fits()
  await pc.shot('76-grok-small-and-dark')
  expect(await pc.allFiles()).toContain('fake-refresh')
  await page.getByRole('button', { name: 'Remove Grok Build' }).click()
  await expect(page.locator('.item')).toHaveCount(0)
  expect(await pc.allFiles()).not.toContain('fake-refresh')
})
