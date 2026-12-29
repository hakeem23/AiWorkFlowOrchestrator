import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { PRESETS } from '../src/gateway/presets'
import { createApp, type App } from '../src/main/handlers'
import type { Ask, Live, Run } from '../src/shared/run'
import { pollutedClaude, realClaude, type PollutedClaude } from './fake-claude'
import type { Reply } from './fake-provider'
import { fakeService, type FakeService, type FakeTool } from './fake-service'

// The template for a Jira ticket from start to end: the real Claude Code, a real Git project, a fake model and a fake Jira.

const input = { type: 'object', properties: { cloudId: { type: 'string' }, issueIdOrKey: { type: 'string' }, commentBody: { type: 'string', title: 'Comment' } } }
const JIRA: FakeTool[] = [
  'getAccessibleAtlassianResources', 'getJiraIssue', 'listJiraIssueComments', 'listJiraIssueTransitions', 'addOrEditJiraIssueComment', 'transitionJiraIssue', 'deleteJiraIssue'
].map((name) => ({ name, description: name, inputSchema: input }))

let claude: PollutedClaude
let jira: FakeService
let app: App
let dir: string
let project: string
let runs: Run[]
let lives: Live[]
const address = PRESETS.jira!.address
const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()

describe.skipIf(!realClaude)('a Jira ticket', () => {
  beforeEach(async () => {
    claude = await pollutedClaude()
    jira = await fakeService('browser')
    jira.tools = JIRA
    PRESETS.jira!.address = jira.address
    dir = mkdtempSync(join(tmpdir(), 'aiwf ticket '))
    project = join(dir, 'shop')
    mkdirSync(project)
    writeFileSync(join(project, 'price.js'), 'module.exports = (p) => p * 0.8 * 0.8\n')
    git(project, 'init', '-b', 'main')
    git(project, 'config', 'user.name', 'Test')
    git(project, 'config', 'user.email', 'test@example.com')
    git(project, 'add', '-A')
    git(project, 'commit', '-m', 'first')
    writeFileSync(join(project, 'notes.txt'), 'my own work, not committed')
    runs = []
    lives = []
    const keys = new Map<string, string>()
    app = createApp({
      configDir: join(dir, 'config'), dataDir: join(dir, 'data'),
      secrets: { get: async (id) => keys.get(id) ?? '', set: async (id, key) => void keys.set(id, key), remove: async (id) => void keys.delete(id) },
      confirm: async () => true, pickSave: async () => null, pickOpen: async () => null, pickFolder: async () => project, startup: { get: () => null, set() {} },
      trash: async () => {}, open: async () => {}, browse: jira.browse,
      send: (event, data) => void (event === 'run' ? runs.push(data as Run) : event === 'live' && lives.push(data as Live)),
      tell: () => {}
    })
  })
  afterEach(async () => {
    PRESETS.jira!.address = address
    await app.close()
    await jira.close()
    await claude.close()
    rmSync(dir, { recursive: true, force: true, maxRetries: 10 })
  })

  async function until<T>(look: () => T | undefined | null | false): Promise<T> {
    for (const end = Date.now() + 40_000; Date.now() < end; await new Promise((done) => setTimeout(done, 20))) {
      const found = look()
      if (found) return found
    }
    throw new Error(`This did not happen in time. ${JSON.stringify(runs.at(-1)?.steps.map((s) => [s.id, s.status, s.error]))}`)
  }
  /** Waits until the run stands still, for the `count`-th time. */
  const stands = (count: number): Promise<Run> => until(() => runs.filter((r) => r.status !== 'running')[count - 1])
  const asks = (known: string[]): Promise<Ask> => until(() => lives.at(-1)?.asks.find((a) => !known.includes(a.id)))
  const uses = (name: string, input: object): Reply => ({ tools: [{ name, input }] })
  /** Which step a request of the model belongs to, and how often the model has answered in it already. */
  const where = (body: any): [string, number] => [
    /# Your step: ([^\\]+)/.exec(JSON.stringify(body.messages))?.[1] ?? '',
    (body.messages as any[]).filter((m) => m.role === 'assistant').length
  ]

  it('changes nothing in Jira before the plan is approved, and asks after three reviews that found problems', async () => {
    const reviews = ['CHANGES NEEDED', 'CHANGES NEEDED', 'CHANGES NEEDED', 'PASS']
    let reviewed = 0
    const steps: string[] = []
    claude.fake.answer = (body) => {
      const [step, turn] = where(body)
      if (turn === 0) steps.push(step)
      const copy = lastCopy()
      if (step === 'Analyze' && turn === 0) return uses('mcp__app__jira_getJiraIssue', { cloudId: 'c', issueIdOrKey: 'SHOP-1' })
      if (step === 'Analyze' && turn === 1) return uses('Read', { file_path: join(copy, 'price.js') })
      if (step === 'Implement' && turn === 0) return uses('Write', { file_path: join(copy, 'price.js'), content: `module.exports = (p) => p * 0.8 // ${steps.length}\n` })
      if (step === 'Implement' && turn === 1) return uses('Bash', { command: 'node -e "console.log(require(\'./price.js\')(10))"', description: 'Runs the test' })
      if (step === 'Review') return { text: `Look at line 1.\n\nRESULT: ${reviews[reviewed++]}` }
      if (step === 'Update ticket' && turn === 0) return uses('mcp__app__jira_addOrEditJiraIssueComment', { cloudId: 'c', issueIdOrKey: 'SHOP-1', commentBody: 'Fixed on a branch.' })
      if (step === 'Update ticket' && turn === 1) return uses('mcp__app__jira_transitionJiraIssue', { cloudId: 'c', issueIdOrKey: 'SHOP-1' })
      return { text: `The file of ${step}` }
    }
    const lastCopy = (): string => runs.at(-1)?.project?.folder ?? project

    const { api } = app
    await api.addConnection({ provider: 'claude', signIn: 'plan', key: '', address: '' })
    await api.addService({ preset: 'jira', name: '', address: '', command: '', signIn: 'browser', key: '', email: '', header: '', env: '', clientId: '', clientSecret: '' })
    const { id, ...workflow } = await api.createFromTemplate('jira-ticket', 'Jira ticket')
    await expect(api.startRun(id, ['SHOP-1'])).rejects.toThrow('Pick the project folder')
    await api.saveWorkflow(id, { ...workflow, folder: (await api.pickFolder())! })
    expect(await api.lookAtFolder(project)).toEqual({ folder: project, git: true, branch: 'main', dirty: true })
    const run = await api.startRun(id, ['SHOP-1'])

    const first = await stands(1)
    expect(first.steps.map((s) => s.status)).toEqual(['done', 'done', 'waiting', 'pending', 'pending', 'pending'])
    expect(jira.calls.map((c) => c.tool)).toEqual(['getJiraIssue'])
    await api.answerRun(run, first.steps[2]!.id, { ok: true, text: 'My better plan' })

    // The command of each try needs an OK. "For the rest of this step" also covers the later tries.
    const question = await asks([])
    expect(question).toMatchObject({ tool: 'project.run', title: 'Project folder: Run command', canRepeat: true })
    expect(question.fields[0]!.value).toContain('price.js')
    await api.decide(run, question.id, { allow: true, always: true })
    const second = await stands(2)
    expect(second.steps.map((s) => s.status)).toEqual(['done', 'done', 'done', 'done', 'waiting', 'pending'])
    expect(second.steps[4]).toMatchObject({ failures: 3, rounds: 2 })
    expect(steps).toEqual(['Analyze', 'Plan', 'Implement', 'Review', 'Implement', 'Review', 'Implement', 'Review'])
    expect(jira.calls).toHaveLength(1)
    expect(await api.readRunFile(run, 'review/review.md')).toContain('RESULT: CHANGES NEEDED')

    await api.answerRun(run, 'review', { ok: false, notes: 'Only fix line 1' })
    const comment = await asks([question.id])
    expect(comment).toMatchObject({ title: 'Jira: Add or edit Jira issue comment', fields: expect.arrayContaining([{ label: 'Comment', value: 'Fixed on a branch.', name: 'commentBody' }]) })
    expect(jira.calls).toHaveLength(1)
    await api.decide(run, comment.id, { allow: true, always: false })
    const move = await asks([question.id, comment.id])
    await api.decide(run, move.id, { allow: false, reason: 'I do that myself' })
    const end = await stands(3)
    expect([end.status, end.steps[5]!.error]).toEqual(['done', undefined])
    expect(jira.calls.map((c) => c.tool)).toEqual(['getJiraIssue', 'addOrEditJiraIssueComment'])
    const prompts = claude.fake.messages.map((m) => JSON.stringify(m))
    expect(prompts.some((p) => p.includes('My better plan') && p.includes('Only fix line 1'))).toBe(true)
    expect(prompts.at(-1)).toContain('They said: I do that myself')
    expect(prompts.join()).not.toMatch(/zebra/i)

    // The person's own folder is as it was. The work is on a branch, one commit for each try.
    expect(readFileSync(join(project, 'price.js'), 'utf8')).toBe('module.exports = (p) => p * 0.8 * 0.8\n')
    expect(git(project, 'status', '--porcelain')).toBe('?? notes.txt')
    expect(git(project, 'branch', '--show-current')).toBe('main')
    const { branch, folder } = end.project!
    expect(git(project, 'log', '--format=%s', `main..${branch}`).split('\n')).toEqual(Array(4).fill('Jira ticket: Implement'))
    expect(await api.readRunFile(run, 'implement/changes.diff')).toContain('+module.exports = (p) => p * 0.8 //')
    await api.removeCode(run)
    expect([existsSync(folder), git(project, 'branch', '--list', branch) !== '']).toEqual([false, true])
    expect(runs.at(-1)!.project!.removed).toBe(true)
  }, 120_000)
})
