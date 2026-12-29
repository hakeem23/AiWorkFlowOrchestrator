import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { expect } from '@playwright/test'
import type { Reply } from '../fake-provider'
import { fakeService, type FakeService, type FakeTool } from '../fake-service'
import { git, shop, test, twoSteps } from './fixtures'

const uses = (name: string, input: object): Reply => ({ tools: [{ name, input }] })
const input = {
  type: 'object',
  properties: { cloudId: { type: 'string' }, issueIdOrKey: { type: 'string', title: 'Issue' }, commentBody: { type: 'string', title: 'Comment' }, transition: { type: 'string' } }
}
const JIRA: FakeTool[] = Object.entries({
  getAccessibleAtlassianResources: 'Lists the sites you can use.', getJiraIssue: 'Reads one work item.', listJiraIssueComments: 'Lists comments.',
  listJiraIssueTransitions: 'Lists the statuses a work item can move to.', searchJiraIssuesUsingJql: 'Finds work items.',
  addOrEditJiraIssueComment: 'Adds a comment to a work item, or changes one.', transitionJiraIssue: 'Moves a work item to another status.', createJiraIssue: 'Creates a work item.'
}).map(([name, description]) => ({ name, description, inputSchema: input }))

async function withService(signIn: Parameters<typeof fakeService>[0], known: string, work: (service: FakeService) => Promise<void>): Promise<void> {
  const service = await fakeService(signIn, known)
  try {
    await work(service)
  } finally {
    await service.close()
  }
}

test('a Jira ticket goes from start to end, and nothing changes in Jira before the plan is approved', async ({ fake, start }) => {
  test.setTimeout(90_000)
  const pc = await start()
  const { page } = pc
  const project = shop(pc)
  await withService('browser', 'https://mcp.atlassian.com/v2/mcp', async (jira) => {
    jira.tools = JIRA
    await pc.redirect('https://mcp.atlassian.com', jira)
    await pc.connectClaudeCode()
    await pc.go('Tools')
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    await expect(page.getByText('Jira is connected, with 8 tools.')).toBeVisible()
    await page.getByText('8 tools').first().click()
    await expect(page.getByRole('group', { name: 'Jira: Get Jira issue' }).getByRole('radio', { name: 'Allow' })).toBeChecked()
    await expect(page.getByRole('group', { name: 'Jira: Transition Jira issue' }).getByRole('radio', { name: 'Ask me' })).toBeChecked()
    await expect(page.getByRole('group', { name: 'Jira: Search Jira issues using JQL' })).toBeVisible()
    await pc.fits()
    await pc.shot('20-tools')

    await pc.go('Workflows')
    await page.getByRole('button', { name: 'New workflow' }).click()
    await page.getByRole('dialog').getByLabel('Start with').selectOption('Jira ticket')
    await expect(page.getByRole('dialog').getByLabel('Name')).toHaveValue('Jira ticket')
    await pc.shot('21-template')
    await page.getByRole('dialog').getByRole('button', { name: 'Create' }).click()
    await expect(page.getByRole('button', { name: /^Update ticket/ })).toBeVisible()
    await page.getByRole('button', { name: 'Run', exact: true }).click()
    await expect(page.getByText('A step uses the project folder. Pick it here.')).toBeVisible()
    await pc.answer(true, project)
    await page.getByRole('button', { name: 'Pick folder' }).click()
    await expect(page.getByText('made from the last commit on main. It does not have your changes')).toBeVisible()
    await pc.shot('22-ticket-workflow')
    await page.getByRole('button', { name: /^Review/ }).click()
    await page.getByText('If it finds problems', { exact: false }).last().click()
    await pc.shot('23-review-step')

    const reviews = ['CHANGES NEEDED', 'CHANGES NEEDED', 'CHANGES NEEDED', 'PASS']
    let tries = 0
    fake.answer = (body) => {
      const text = JSON.stringify(body.messages)
      const step = /# Your step: ([^\\]+)/.exec(text)?.[1]
      const turn = body.messages.filter((m: { role: string }) => m.role === 'assistant').length
      if (step === 'Analyze' && !turn) return uses('mcp__app__jira_getJiraIssue', { cloudId: 'c', issueIdOrKey: 'SHOP-142' })
      if (step === 'Plan') return { text: '# Plan\n\n1. Remove the second discount in price.js.\n2. Run the test.' }
      if (step === 'Implement' && !turn) return uses('Write', { file_path: 'price.js', content: `module.exports = (price, code) => price * (code ? 0.8 : 1)\n// Try ${++tries}\n` })
      if (step === 'Implement' && turn === 1) return uses('Bash', { command: 'node -p "require(\'./price.js\')(10, 1)"', description: 'Checks the price' })
      if (step === 'Review') return { text: `## Findings\n\n- price.js, line 2: a comment that says nothing.\n\nRESULT: ${reviews[tries - 1]}` }
      if (step === 'Update ticket' && !turn) {
        return uses('mcp__app__jira_addOrEditJiraIssueComment', { cloudId: 'c', issueIdOrKey: 'SHOP-142', commentBody: 'The discount is applied once now.\n\nTested with one and two codes.' })
      }
      if (step === 'Update ticket' && turn === 1) return uses('mcp__app__jira_transitionJiraIssue', { cloudId: 'c', issueIdOrKey: 'SHOP-142', transition: 'In review' })
      return { text: `# ${step}\n\nDone.` }
    }
    await pc.run('SHOP-142')

    // 1. The plan waits for the person, and nothing was changed anywhere.
    const card = page.getByRole('region', { name: 'This run needs you' })
    await expect(card.getByRole('heading', { name: 'Approve plan' })).toBeVisible()
    await expect(pc.facts).toContainText('Waiting for you')
    await expect(page.getByRole('navigation').getByText('1 waiting for you')).toBeVisible()
    expect(jira.calls.map((c) => c.tool)).toEqual(['getJiraIssue'])
    const plan = card.getByLabel('plan.md')
    await expect(plan).toHaveValue(/Remove the second discount/)
    await plan.fill('# Plan\n\nKeep the function on one line.')
    await pc.shot('24-approval')
    await pc.go('Workflows')
    await expect(page.getByRole('button', { name: 'A run waits for you' })).toBeVisible()
    await pc.shot('25-waiting-in-the-diagram')
    await page.getByRole('button', { name: 'A run waits for you' }).click()
    await expect(plan).toHaveValue(/on one line/) // What was typed is still there.
    await card.getByRole('button', { name: 'Approve my version' }).click()

    // 2. A command needs an OK. After three reviews with problems, the person decides.
    await expect(card.getByText('Project folder: Run command')).toBeVisible()
    await expect(card).toContainText('Checks the price')
    await pc.shot('26-command')
    await card.getByRole('button', { name: 'Allow for the rest of this step' }).click()
    await expect(card.getByRole('heading', { name: 'Review found problems 3 times in a row' })).toBeVisible({ timeout: 30_000 })
    expect(jira.calls).toHaveLength(1)
    await expect(page.locator('pre')).toContainText('a comment that says nothing')
    await pc.shot('27-limit')
    await card.getByRole('button', { name: 'Try again' }).click()
    await card.getByLabel('Your notes').fill('Leave the comment out.')
    await card.getByRole('button', { name: 'Try once more' }).click()

    // 3. The person sees each change in Jira before it happens.
    await expect(card.getByText('Jira: Add or edit Jira issue comment')).toBeVisible({ timeout: 30_000 })
    await expect(card).toContainText('Tested with one and two codes.')
    expect(jira.calls).toHaveLength(1)
    await pc.shot('28-comment')
    await card.getByRole('button', { name: 'Allow', exact: true }).click()
    await expect(card.getByText('Jira: Transition Jira issue')).toBeVisible()
    await card.getByRole('button', { name: "Don't allow" }).click()
    await card.getByLabel('Why not?').fill('I move it myself')
    await card.getByRole('button', { name: "Don't allow" }).click()
    await expect(pc.facts).toContainText('Done')
    expect(jira.calls.map((c) => c.tool)).toEqual(['getJiraIssue', 'addOrEditJiraIssueComment'])
    expect(JSON.stringify(fake.messages)).toContain('They said: I move it myself')
    expect(JSON.stringify(fake.messages)).toContain('Leave the comment out.')
    await expect(page.getByRole('region', { name: 'Changed outside this app' })).toContainText('Jira: Add or edit Jira issue comment')

    // 4. The work is on a branch. The person's own folder is as it was.
    await page.getByRole('button', { name: 'report.md' }).click()
    await page.getByLabel('All files of Implement').selectOption({ label: 'changes.diff' })
    await expect(page.locator('pre.diff .plus').first()).toContainText('module.exports')
    await pc.shot('29-done')
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.locator('pre.diff').scrollIntoViewIfNeeded()
    await pc.shot('29-diff-dark')
    await pc.fits()
    await page.getByLabel('All files of Implement').selectOption({ label: 'report.md, round 1' })
    expect(git(project, 'status', '--porcelain')).toBe('?? notes.txt')
    const code = page.getByRole('region', { name: 'Code', exact: true })
    const branch = (await code.locator('.file').textContent())!
    expect(git(project, 'log', '--format=%s', `main..${branch}`).split('\n')).toHaveLength(4)
    await code.getByRole('button', { name: 'Remove code folder' }).click()
    await expect(code).toContainText('The folder of this run was removed.')
    expect(existsSync(join(pc.data, 'code', branch.replace('aiwf/', '')))).toBe(false)
    expect(await pc.allFiles()).not.toMatch(/fake-access|fake-refresh/)
  })
})

test('a step can be given to the person, and gets its text back', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  await twoSteps(pc)
  await page.getByLabel('What happens here').selectOption('approval')
  await expect(page.getByLabel('File to show me')).toHaveValue('analyze-ticket/analyze-ticket.md')
  await expect(page.getByLabel('If I send it back, repeat from')).toHaveValue('analyze-ticket')
  await page.getByLabel('What happens here').selectOption('ai')
  await expect(page.getByLabel('Instructions', { exact: true })).toHaveValue('Write a plan from the analysis.')
  await expect(page.getByLabel('Model', { exact: true })).toHaveValue('gpt-oss:20b')
  await page.getByLabel('What happens here').selectOption('approval')
  // The page follows a long text to its end, also when many lines come in at once.
  // When the run needs the person, it goes back to where that is said.
  fake.answer = () => ({ text: `More${'\n'.repeat(20)}`.repeat(20), delay: 60 })
  const place = () => page.locator('.runs .page').evaluate((e) => e.scrollTop)
  await pc.run('SHOP-142')
  const card = page.getByRole('region', { name: 'This run needs you' })
  await expect.poll(place, { intervals: [100] }).toBeGreaterThan(300)
  await expect(card.getByRole('heading', { name: 'Write plan' })).toBeInViewport()
  await card.getByRole('button', { name: 'Send back' }).click()
  await card.getByRole('button', { name: 'Send back to Analyze ticket' }).click()
  await expect(card.getByRole('alert')).toHaveText('Say what should change.')
  await pc.smallAndDark()
  await pc.shot('32-approval-dark')
  await pc.fits()
  await card.getByLabel('What should change?').fill('Shorter')
  await card.getByRole('button', { name: 'Send back to Analyze ticket' }).click()
  await expect(page.getByText('Round 2').first()).toBeAttached()
  // Someone who scrolls up to read stays there while more text comes in.
  await expect.poll(place, { intervals: [50] }).toBeGreaterThan(300)
  const paper = page.locator('.runs pre')
  await page.locator('.runs .page').evaluate((e) => void (e.scrollTop = 40))
  const tall = await paper.evaluate((e) => e.clientHeight)
  await expect.poll(() => paper.evaluate((e) => e.clientHeight), { intervals: [50] }).toBeGreaterThan(tall + 400)
  expect(await place()).toBe(40)
  await expect(card).toBeVisible()
  await page.getByRole('button', { name: 'Stop run' }).click()
  await expect(card.getByRole('heading')).toHaveText('Stopped at Write plan')
  await expect(card.getByRole('button', { name: 'Skip this step' })).toHaveCount(0)
  await card.getByRole('button', { name: 'Continue' }).click()
  await card.getByRole('button', { name: 'Approve and continue' }).click()
  await expect(pc.facts).toContainText('Done')
})

test('connects services by address and by command, with a rule for each tool', async ({ fake, start }) => {
  const pc = await start()
  const { page } = pc
  const box = page.locator('form.box')
  await withService({ header: 'X-Key', value: 'fake-secret-key-123456' }, '', async (tickets) => {
    await pc.connectOllama()
    await pc.go('Tools')
    await box.getByLabel('Service').selectOption('Another service, by address (MCP)')
    await box.getByLabel('Name').fill('Tickets')
    await box.getByLabel('Address').fill(tickets.address)
    await box.getByLabel('How to sign in').selectOption('Key')
    await box.getByLabel('Key', { exact: true }).fill('wrong')
    await box.getByLabel('Header').fill('X-Key')
    await box.getByRole('button', { name: 'Connect' }).click()
    await expect(box.getByRole('alert')).toBeVisible()
    await box.getByLabel('Key', { exact: true }).fill('fake-secret-key-123456')
    await box.getByRole('button', { name: 'Connect' }).click()
    await expect(page.getByText('Tickets is connected, with 3 tools.')).toBeVisible()
    expect(await pc.allFiles()).not.toContain('fake-secret-key')

    await box.getByLabel('Service').selectOption('A program on this computer (MCP)')
    await box.getByLabel('Name').fill('Program')
    await box.getByLabel('Command').fill(`node "${join(import.meta.dirname, '..', 'bin', 'fake-mcp.mjs')}"`)
    await box.getByRole('button', { name: 'Connect' }).click()
    await expect(box.getByRole('alert')).toHaveText('Program did not start as an MCP server. It said: FAKE_TOKEN is missing')
    await box.getByLabel('Variables for the program').fill('FAKE_TOKEN=fake-token')
    await box.getByRole('button', { name: 'Connect' }).click()
    await expect(page.getByText('Program is connected, with 1 tool.')).toBeVisible()
    await pc.answer(true)
    await page.getByRole('button', { name: 'Remove Program' }).click()
    await expect(page.getByRole('button', { name: 'Remove Program' })).toHaveCount(0)

    const item = page.locator('.item', { has: page.getByRole('button', { name: 'Remove Tickets' }) })
    await item.getByText('3 tools').click()
    await item.getByRole('group', { name: 'Tickets: Delete ticket' }).getByRole('radio', { name: 'Block' }).click({ force: true })
    await expect(item).toContainText('1 allowed, 1 ask you, 1 blocked')
    await pc.shot('30-services')

    // Only what was added to the step can be used, and what is blocked cannot even be picked.
    await pc.newWorkflow('Tickets', 'Ticket')
    await pc.addStep('Read ticket', 'Ollama', 'gpt-oss:20b', 'low', 'Read it.')
    await page.getByText('Tools none').click()
    const add = page.getByLabel('Add a tool')
    await expect(add.locator('option')).toHaveText(['Pick one', 'Read files', 'Edit files', 'Run commands', 'Get ticket', 'Add comment'])
    await add.selectOption('Get ticket')
    await add.selectOption('Read files')
    await expect(page.getByText('Pick the project folder of this workflow first.')).toBeVisible()
    await pc.shot('31-step-tools')
    await page.getByRole('button', { name: 'Remove Project folder: Read files' }).click()
    await page.getByRole('button', { name: 'Preview full prompt' }).click()
    await expect(page.getByRole('dialog')).toContainText('Tickets: Get ticket. The model also gets the description of each.')
    await page.getByRole('dialog').getByRole('button', { name: 'Close' }).click()
    fake.answer = (_b, n) => (n === 1 ? uses('tickets_getTicket', { ticketKey: 'A-1' }) : { text: 'Read it.' })
    await pc.run('A-1')
    await expect(pc.facts).toContainText('Done')
    expect(tickets.calls).toEqual([{ tool: 'getTicket', input: { ticketKey: 'A-1' } }])
    expect(fake.messages[0].tools.map((t: { name: string }) => t.name)).toEqual(['tickets_getTicket'])
  })
})

test('a sign-in in the browser can be cancelled', async ({ start }) => {
  const pc = await start()
  const { page } = pc
  await withService('browser', '', async (tickets) => {
    tickets.person = 'nothing'
    await pc.app.evaluate(({ shell }) => { shell.openExternal = async () => {} })
    await pc.go('Tools')
    const box = page.locator('form.box')
    await box.getByLabel('Service').selectOption('Another service, by address (MCP)')
    await box.getByLabel('Address').fill(tickets.address)
    await box.getByLabel('How to sign in').selectOption('In my browser')
    await box.getByRole('button', { name: 'Connect' }).click()
    await expect(box.getByText('Finish signing in in your browser.')).toBeVisible()
    await expect.poll(() => tickets.registered).toBe(1)
    await box.getByRole('button', { name: 'Cancel' }).click()
    await expect(box.getByRole('button', { name: 'Connect' })).toBeEnabled()
    await expect(box.getByRole('alert')).toHaveCount(0)
    await expect(page.getByRole('button', { name: /^Remove/ })).toHaveCount(0)
  })
})
