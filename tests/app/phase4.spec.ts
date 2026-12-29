import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import { realCodex } from '../fake-codex'
import type { Computer } from './computer'
import { git, shop, test } from './fixtures'

const EFFORT: Record<string, string> = { 'gpt-oss:20b': 'low', qwen3: 'on' }

/** Adds a step with the + button of this name, and gives it a model. */
async function add(pc: Computer, button: string, name: string, model: string, instructions: string): Promise<void> {
  const { page } = pc
  await page.getByRole('button', { name: button, exact: true }).click()
  await expect(page.getByLabel('Name', { exact: true })).toBeFocused()
  await page.keyboard.type(name)
  await page.getByLabel('Model', { exact: true }).selectOption({ label: model })
  await page.getByRole('radio', { name: EFFORT[model]!, exact: true }).check({ force: true })
  await page.getByLabel('Instructions', { exact: true }).fill(instructions)
}

/** Adds a step with branches with the + button of this name, and names its branches. */
async function split(pc: Computer, button: string, type: 'parallel' | 'condition', name: string, branches: string[]): Promise<void> {
  const { page } = pc
  await page.getByRole('button', { name: button, exact: true }).click()
  await page.getByLabel('What happens here').selectOption(type)
  await page.getByLabel(type === 'parallel' ? 'Name' : 'Question', { exact: true }).fill(name)
  const word = type === 'parallel' ? 'Branch' : 'Answer'
  for (let i = 3; i <= branches.length; i++) await page.getByRole('button', { name: /^Add (a branch|an answer)$/ }).click()
  for (const [i, branch] of branches.entries()) await page.getByLabel(`${word} ${i + 1}`, { exact: true }).fill(branch)
}

/** Something that a fake model waits for before it answers. */
const gate = (): { open(): void; closed: Promise<void> } => {
  let open = (): void => {}
  const closed = new Promise<void>((done) => (open = done))
  return { open: () => open(), closed }
}
const promptOf = (body: any): string => JSON.stringify(body.messages.at(-1).content)

test('two models work at the same time, their results meet in one step, and a question picks the way', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  await pc.connectOllama()
  await pc.newWorkflow('Two opinions', 'Topic')
  await split(pc, 'Add a step at the start', 'parallel', 'Ask both', ['GPT', 'Qwen'])
  await pc.shot('40-empty-branches')
  await add(pc, 'Add a step to GPT', 'Ask GPT', 'gpt-oss:20b', 'Give your opinion.')
  await add(pc, 'Add a step to Qwen', 'Ask Qwen', 'qwen3', 'Give your opinion.')
  await add(pc, 'Add a step after Ask both', 'Compare', 'qwen3', 'Compare the two opinions.')
  await split(pc, 'Add a step after Compare', 'condition', 'Do they agree?', ['Yes', 'No'])
  await pc.shot('41-condition')
  await add(pc, 'Add a step to No', 'Explain', 'qwen3', 'Explain where they differ.')
  await pc.shot('42-diagram')
  await page.getByRole('button', { name: /^Compare/ }).click()
  await expect(page.getByText('It also answers "Do they agree?" at the end of its file.')).toBeVisible()

  // Neither of the two gets an answer before both have asked.
  const both = gate()
  let asked = 0
  fake.answer = async (body) => {
    const prompt = promptOf(body)
    if (prompt.includes('Give your opinion.')) {
      if (++asked === 2) setTimeout(both.open, 1500)
      await both.closed
      return { text: `Opinion of ${body.model}` }
    }
    return { text: prompt.includes('Compare the two') ? 'They differ.\n\nANSWER: No' : 'One is about cost, the other about time.' }
  }
  await pc.run('Tabs or spaces')
  const list = page.locator('.runs .list').first()
  await expect(list.getByText('Running', { exact: true })).toHaveCount(3) // The two models, and the step around them.
  await pc.shot('43-two-running')
  await pc.go('Workflows')
  await expect(page.getByRole('button', { name: /^Ask GPT.*Running/ })).toBeVisible()
  await expect(page.getByRole('button', { name: /^Ask Qwen.*Running/ })).toBeVisible()
  await pc.shot('44-diagram-running')
  await pc.go('Runs')
  await expect(pc.facts).toContainText('Done')
  expect(asked).toBe(2)
  const compare = fake.messages.map(promptOf).find((p) => p.includes('Compare the two'))!
  expect(compare).toContain('Opinion of gpt-oss:20b')
  expect(compare).toContain('Opinion of qwen3')
  await expect(list).toContainText('Answer: No')
  await expect(list.getByRole('region', { name: 'Yes' })).toHaveCount(0) // It has no steps, so there is nothing to show.
  await expect(list.getByRole('region', { name: 'No' })).toContainText('Explain')
  await expect(page.locator('pre')).toHaveText('One is about cost, the other about time.\n')
  await pc.shot('45-done')

  // The file on disk says where each step is.
  const file = JSON.parse(await readFile(join(pc.data, 'workflows', 'two-opinions', 'workflow.json'), 'utf8'))
  expect(file.steps.map((s: any) => [s.id, s.type, s.in?.branch ?? ''])).toEqual([
    ['ask-both', 'parallel', ''],
    ['ask-gpt', 'ai', 'GPT'],
    ['ask-qwen', 'ai', 'Qwen'],
    ['compare', 'ai', ''],
    ['do-they-agree', 'condition', ''],
    ['explain', 'ai', 'No']
  ])
  expect(file.links).toContainEqual({ from: 'do-they-agree', to: 'explain', when: 'No' })
})

test('a branch can need the person while the other one still works', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  await pc.connectOllama()
  await pc.newWorkflow('Release')
  await split(pc, 'Add a step at the start', 'parallel', 'Prepare', ['Notes', 'Checks'])
  await add(pc, 'Add a step to Notes', 'Write notes', 'qwen3', 'Write the notes.')
  await page.getByRole('button', { name: 'Add a step after Write notes' }).click()
  await page.getByLabel('What happens here').selectOption('approval')
  await expect(page.getByLabel('Name', { exact: true })).toHaveValue('Approve write-notes')
  await add(pc, 'Add a step to Checks', 'Check the text', 'gpt-oss:20b', 'Check it.')
  await split(pc, 'Add a step after Prepare', 'condition', 'Publish it?', ['Yes', 'No', 'Later'])
  await page.getByLabel('Who answers it').selectOption({ label: 'Me' })
  await add(pc, 'Add a step to Yes', 'Publish', 'qwen3', 'Publish it.')
  await add(pc, 'Add a step to Later', 'Write a reminder', 'qwen3', 'Write it.')

  const check = gate()
  let checks = 0
  fake.answer = async (body) => {
    if (!promptOf(body).includes('Check it.')) return { text: `# Notes\n\n${'Something is new.\n'.repeat(4)}` }
    if (++checks > 1) return { text: 'All good.' }
    await check.closed
    return { status: 400, message: 'prompt is too long' }
  }
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  const cards = page.getByRole('region', { name: 'This run needs you' })
  await expect(cards).toHaveCount(1)
  await expect(cards).toContainText('Approve write-notes')
  await expect(pc.facts).toContainText('Waiting for you')
  await expect(page.getByRole('navigation').getByText('1 waiting for you')).toBeVisible()
  await cards.getByRole('textbox', { name: 'write-notes.md' }).fill('My own notes')

  // The other branch fails meanwhile. What the person was typing stays where it is.
  check.open()
  await expect(cards).toHaveCount(2)
  await expect(cards.nth(0)).toContainText('Approve write-notes')
  await expect(cards.nth(0).getByRole('textbox', { name: 'write-notes.md' })).toBeFocused()
  await expect(cards.nth(1)).toContainText('Check the text could not finish')
  await pc.shot('46-two-needs')
  await cards.nth(0).getByRole('button', { name: 'Approve my version' }).click()
  await expect(cards).toHaveCount(1)
  await cards.getByRole('button', { name: 'Try again' }).click()
  await expect(cards.getByRole('heading')).toHaveText('Publish it?')
  await expect(cards.locator('pre')).toHaveText('All good.\n')
  await expect(pc.facts).toContainText('Waiting for you')
  await pc.shot('47-question')
  await pc.smallAndDark() // The rest has to work there, too.
  await pc.fits()
  await pc.shot('47-question-small')
  await cards.getByRole('button', { name: 'Later', exact: true }).click()
  await expect(pc.facts).toContainText('Done')
  const list = page.locator('.runs .list').first()
  await expect(list).toContainText('Answer: Later')
  await expect(list.getByRole('region', { name: 'Yes' })).toHaveText('Yes not taken')
  await expect(list.getByRole('region', { name: 'Later' })).toContainText('Write a reminder')
  await pc.shot('48-answered')

  // Stopping ends all branches, and going on starts them all again.
  fake.answer = () => ({ text: 'slow '.repeat(200), delay: 100 })
  await pc.go('Workflows')
  await page.getByRole('button', { name: 'Run', exact: true }).click()
  await expect(list.getByText('Running', { exact: true })).toHaveCount(3)
  await page.getByRole('button', { name: 'Stop run' }).click()
  await expect(cards.getByRole('heading')).toHaveText('Stopped at Write notes and Check the text')
  await cards.getByRole('group', { name: 'Check the text' }).getByRole('button', { name: 'Use another model' }).click()
  await cards.getByLabel('Model', { exact: true }).selectOption('qwen3')
  await cards.getByRole('radio', { name: 'off' }).check({ force: true })
  await pc.fits()
  await pc.shot('49-stopped')
  fake.answer = () => ({ text: 'Fine.' })
  await cards.getByRole('button', { name: 'Try with this model' }).click()
  await expect(cards.getByRole('heading')).toHaveText('Approve write-notes')
  await expect(list).toContainText('qwen3')
  await expect(list.getByText('gpt-oss:20b')).toHaveCount(0)
})

test('a step can become any other kind and back, and moves through branches', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  const kind = page.getByLabel('What happens here')
  const field = (label: string) => page.getByLabel(label, { exact: true })
  const press = (name: string): Promise<void> => page.getByRole('button', { name, exact: true }).click()
  /** Where the steps are, read from the file on disk. */
  const places = async (): Promise<string> => {
    const { steps } = JSON.parse(await readFile(join(pc.data, 'workflows', 'kinds', 'workflow.json'), 'utf8'))
    return steps.map((s: any) => s.id + (s.in ? ` in ${s.in.branch}` : '')).join(', ')
  }
  await pc.connectOllama()
  await pc.newWorkflow('Kinds', 'Topic')
  await add(pc, 'Add a step at the start', 'Think', 'qwen3', 'Think about it.')
  await expect(kind.locator('option:disabled')).toHaveText('I read and approve') // There is nothing to approve yet.
  await add(pc, 'Add a step after Think', 'Judge', 'qwen3', 'Judge it.')

  // Looking at the other choices loses nothing.
  for (const other of ['approval', 'parallel', 'condition', 'ai']) await kind.selectOption(other)
  await expect(field('Name')).toHaveValue('Judge')
  await expect(field('Instructions')).toHaveValue('Judge it.')

  // What is missing is said when Run is pressed, and nothing starts.
  await press('Add a step after Judge')
  await kind.selectOption('condition')
  await press('Run')
  await expect(page.getByText('Write the question. Its answer decides how the run goes on.')).toBeVisible()
  await field('Question').fill('Is it good?')
  await press('Run')
  await expect(page.getByRole('alert')).toHaveText('Add a step to at least one answer with + in the diagram.')
  await pc.shot('70-missing')
  await press('Add an answer')
  await field('Answer 3').fill('Maybe')
  await press('Remove Maybe')
  await expect(field('Answer 3')).toHaveCount(0)
  await press('Add an answer')
  await field('Answer 3').fill('Maybe')
  await add(pc, 'Add a step to Maybe', 'Think again', 'qwen3', 'Think again.')
  await page.getByRole('button', { name: /^Is it good/ }).click()
  await expect(kind.locator('option:disabled')).toHaveText(['A model works', 'I read and approve'])
  await expect(page.getByRole('button', { name: 'Remove Maybe' })).toBeDisabled()

  await page.getByRole('button', { name: /^Think again/ }).click()
  await expect.poll(places).toBe('think, judge, is-it-good, think-again in Maybe')
  await press('Move up')
  await expect.poll(places).toBe('think, judge, is-it-good, think-again in No')
  await press('Move down')
  await press('Move down')
  await expect.poll(places).toBe('think, judge, is-it-good, think-again')
  await expect(page.getByRole('button', { name: 'Move down', exact: true })).toBeDisabled()
  await press('Move up')
  await expect.poll(places).toBe('think, judge, is-it-good, think-again in Maybe')
  fake.answer = (_body, n) => ({ text: ['Good.', 'Hard to say.\n\nANSWER: Maybe', 'Still hard to say.'][n - 1] })
  await pc.run('Tea')
  await expect(pc.facts).toContainText('Done')
  await expect(page.locator('pre')).toHaveText('Still hard to say.\n')
})

test('a ChatGPT plan works through Codex, and removing it deletes its sign-in', async ({ fake, start }) => {
  test.skip(!realCodex, 'Codex is not installed')
  const pc = await start()
  const { page } = pc
  const project = shop(pc)
  const waiting = page.getByText('Finish signing in in your browser.')
  await pc.go('Models')
  await page.getByLabel('Provider').selectOption('OpenAI')
  await page.getByLabel('How to sign in').selectOption('My ChatGPT plan, through Codex')
  // This person closes the page again.
  await pc.app.evaluate(({ shell }) => void (shell.openExternal = async () => {}))
  await page.getByRole('button', { name: 'Add connection' }).click()
  await expect(waiting).toBeVisible()
  await pc.fits()
  await pc.shot('60-codex-sign-in')
  await page.getByRole('button', { name: 'Cancel' }).click()
  await expect(waiting).toHaveCount(0)
  await expect(page.locator('.item')).toHaveCount(0)

  await pc.redirect('https://auth.openai.com', { base: fake.url })
  await page.getByRole('button', { name: 'Add connection' }).click()
  await expect(page.getByText(/^Codex is connected, with \d+ models\.$/)).toBeVisible()
  await expect(page.locator('.item')).toContainText('ChatGPT Plus plan')
  await pc.shot('61-codex-connected')

  await pc.newWorkflow('Fix the price')
  await pc.answer(true, project)
  await page.getByRole('button', { name: 'Pick folder' }).click()
  await pc.addStep('Fix it', 'Codex', 'GPT-6.2 Sol', 'high', 'Remove the second discount.')
  await page.getByText('Tools none').click()
  for (const tool of ['Read files', 'Edit files', 'Run commands']) await page.getByLabel('Add a tool').selectOption(tool)
  await page.getByLabel('Rule for Project folder: Edit files').selectOption('Ask me')
  await pc.shot('62-codex-step')
  const line = 'module.exports = (price, code) => price * (code ? 0.8 : 1)'
  const does = (input: string) => ({ tools: [{ name: 'exec', input }] })
  const work = [
    { tools: [{ name: 'read_project_file', input: { path: 'price.js' } }] },
    does(`text(await tools.apply_patch(${JSON.stringify(`*** Begin Patch\n*** Update File: price.js\n@@\n-${line} * (code ? 0.8 : 1)\n+${line}\n*** End Patch`)}))`),
    does('text(await tools.exec_command({ cmd: "node -p \'require(`./price.js`)(10, 1)\'" }))'),
    { text: 'The discount is taken once now.' }
  ]
  let n = 0
  fake.answer = () => work[n++]!
  await pc.run()
  const card = page.getByRole('region', { name: 'This run needs you' })
  await expect(card.getByText('Project folder: Edit file')).toBeVisible()
  await expect(card).toContainText('price.js')
  await expect(page.getByRole('navigation').getByRole('button', { name: /^Runs/ })).toHaveText('Runs1 waiting for you')
  await pc.shot('63-codex-edit')
  await card.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(card.getByText('Project folder: Run command')).toBeVisible()
  await expect(card).toContainText('node -p')
  await pc.shot('64-codex-command')
  await card.getByRole('button', { name: 'Allow', exact: true }).click()
  await expect(pc.facts).toContainText('Done')
  await expect(page.locator('pre')).toHaveText('The discount is taken once now.\n')
  expect(JSON.stringify(fake.messages.at(-1))).toContain('8')
  const branch = (await page.getByRole('region', { name: 'Code', exact: true }).locator('.file').textContent())!
  expect(git(project, 'show', `${branch}:price.js`)).toBe(line)
  expect(git(project, 'status', '--porcelain')).toBe('?? notes.txt')

  // The sign-in is taken back at ChatGPT.
  fake.signedOut = true
  await pc.go('Workflows')
  await pc.run()
  await expect(card).toContainText('ChatGPT did not accept the sign-in. Sign in again on the Models screen, then try again.')
  fake.signedOut = false
  await pc.go('Models')
  await page.getByRole('button', { name: 'Sign in again' }).click()
  await expect(page.locator('.item')).toContainText('Works')
  await pc.go('Runs')
  n = 3
  await card.getByRole('button', { name: 'Try again' }).click()
  await expect(pc.facts).toContainText('Done')

  await pc.go('Models')
  await pc.smallAndDark()
  await pc.fits()
  await pc.shot('65-codex-small-and-dark')
  expect(await pc.allFiles()).toContain('fake-refresh')
  await page.getByRole('button', { name: 'Remove Codex' }).click()
  await expect(page.locator('.item')).toHaveCount(0)
  expect(fake.requests.map((r) => r.path)).toContain('/oauth/revoke')
  expect(await pc.allFiles()).not.toContain('fake-refresh')
  await pc.go('Workflows')
  await expect(page.getByRole('button', { name: /^Fix it/ })).toBeVisible()
})

test('the installed app can start with Windows, and then works without its window', async ({ fake, start }) => {
  test.setTimeout(100_000)
  const pc = await start()
  /** Takes the place of Windows, so that this test never changes what starts on the computer it runs on. */
  const windows = (installed: boolean): Promise<void> =>
    pc.app.evaluate(({ app }, installed) => {
      let now: Electron.Settings = { openAtLogin: false }
      Object.defineProperty(app, 'isPackaged', { value: installed, configurable: true })
      app.setLoginItemSettings = (wanted) => void (now = wanted)
      app.getLoginItemSettings = (asked) => ({ executableWillLaunchAtLogin: now.openAtLogin && now.path === asked?.path, asked: now }) as never
    }, installed)
  const asked = (): Promise<Electron.Settings> => pc.app.evaluate(({ app }) => (app.getLoginItemSettings() as any).asked)
  const visible = (): Promise<boolean> => pc.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.isVisible())

  const box = pc.page.getByRole('checkbox', { name: 'Start with Windows' })
  await windows(false)
  await pc.go('Settings')
  await expect(pc.page.getByText('Only the installed app can do this.')).toBeVisible()
  await expect(box).toBeDisabled()

  await windows(true)
  await pc.go('Models')
  await pc.go('Settings')
  await expect(box).not.toBeChecked()
  await box.check()
  await pc.shot('80-start-with-windows')
  const program = await pc.app.evaluate(() => process.execPath)
  expect(await asked()).toEqual({ openAtLogin: true, path: program, args: ['--hidden'] })
  await pc.go('Models')
  await pc.go('Settings')
  await expect(box).toBeChecked()
  await box.uncheck()
  expect((await asked()).openAtLogin).toBe(false)

  // A run is going when the computer turns off.
  await pc.connectOllama()
  await pc.newWorkflow('Night work')
  await pc.addStep('Think', 'Ollama', 'qwen3', 'on', 'Think.')
  const power = gate()
  fake.answer = async () => {
    await power.closed
    return { text: '' }
  }
  await pc.run()
  await expect.poll(() => fake.messages.length).toBe(1)
  await pc.crash()
  power.open()

  // Windows starts the app again. The run goes on, although nobody has opened the window.
  fake.answer = () => ({ text: 'A good idea.' })
  await pc.open('--hidden')
  await pc.go('Runs')
  await expect(pc.facts).toContainText('Done', { timeout: 70_000 }) // It waits up to a minute for the network.
  expect(await visible()).toBe(false)

  // Opening the app again shows its window, and closing the window only hides it.
  await pc.app.evaluate(({ app }) => void app.emit('second-instance'))
  await expect.poll(visible).toBe(true)
  await pc.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.close())
  await expect.poll(visible).toBe(false)
  await expect(pc.facts).toContainText('Done')
})
