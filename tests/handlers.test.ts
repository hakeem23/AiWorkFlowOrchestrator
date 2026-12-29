import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { messagesAdapter } from '../src/adapters/messages'
import { createApp, type App, type Desktop, type News, type Question } from '../src/main/handlers'
import type { Connection } from '../src/shared/connection'
import type { Live, Run } from '../src/shared/run'
import type { NewService } from '../src/shared/tool'
import { START_FILE, addStep, editStep, isAi, matchIdToName, setTools, setType, type AiStep, type Workflow } from '../src/shared/workflow'
import { fakeProvider, type FakeProvider } from './fake-provider'
import { fakeService, type FakeService } from './fake-service'
import { atEnd, condition, parallel, workflowOf } from './flows'

const KEY = 'fake-secret-key-123456'

interface Computer extends App {
  desktop: Desktop
  keys: Map<string, string>
  sent: Run[]
  lives: Live[]
  asked: Question[]
  trashed: string[]
  told: News[]
  /** The runs that were removed again. */
  gone: string[]
  dir: string
}

let fake: FakeProvider
let answer: boolean
let file: string | null
/** Stands in for the browser. */
let browse: (url: string) => Promise<void>
const open: Computer[] = []

/** One installed copy of the app, with its own folders. Give it another one's folder to open that again. */
async function computer(from?: Computer): Promise<Computer> {
  const dir = from?.dir ?? (await mkdtemp(join(tmpdir(), 'aiwf-app-')))
  const keys = from?.keys ?? new Map<string, string>()
  const sent: Run[] = []
  const lives: Live[] = []
  const asked: Question[] = []
  const trashed: string[] = []
  const told: News[] = []
  const gone: string[] = []
  const desktop: Desktop = {
    configDir: join(dir, 'config'),
    dataDir: join(dir, 'data'),
    secrets: {
      get: async (id) => keys.get(id) ?? '',
      set: async (id, key) => void keys.set(id, key),
      remove: async (id) => void keys.delete(id)
    },
    confirm: async (question) => (asked.push(question), answer),
    pickSave: async () => file,
    pickOpen: async () => file,
    pickFolder: async () => file, startup: { get: () => null, set() {} },
    trash: async (path) => (trashed.push(path), rm(path, { recursive: true })),
    open: async () => {},
    browse: (url) => browse(url),
    send(event, data) {
      if (event === 'run') sent.push(data as Run)
      if (event === 'live') lives.push(data as Live)
      if (event === 'gone') gone.push((data as Run).id)
    },
    tell: (news) => void told.push(news)
  }
  const servers = { claude: { messages: fake.url }, deepseek: { messages: `${fake.url}/anthropic`, models: `${fake.url}/models` }, qwen: `${fake.url}/qwen` }
  const app = createApp(desktop, (c, key) => messagesAdapter(c as Connection & { provider: 'deepseek' }, key, servers))
  const made = { ...app, desktop, keys, sent, lives, asked, trashed, told, gone, dir }
  open.push(made)
  return made
}

beforeEach(async () => {
  fake = await fakeProvider((body) => ({ text: `Written by ${body.model}` }))
  answer = true
  file = null
  browse = async () => {}
})
afterEach(async () => {
  for (const c of open.splice(0)) {
    await c.close()
    await rm(c.dir, { recursive: true, force: true })
  }
  await fake.close()
})

async function flow(c: Computer, instructions = 'Do it.'): Promise<Workflow> {
  const { connections } = await c.api.load()
  let w: Workflow = { name: 'Two models', instructions: '', folder: '', skills: [], memory: false, start: { type: 'manual', fields: ['Topic'] }, steps: [] }
  for (const [name, provider, model, effort] of [['Think', 'deepseek', 'deepseek-v4-pro', 'high'], ['Write', 'local', 'gpt-oss:20b', 'low']] as const) {
    const added = addStep(w, atEnd(w), { connection: connections.find((x) => x.provider === provider)?.id ?? null, model, effort })
    w = matchIdToName(editStep(added.workflow, added.id, { name, instructions }), added.id).workflow
  }
  return w
}
async function connected(): Promise<Computer> {
  const c = await computer()
  await c.api.addConnection({ provider: 'deepseek', signIn: 'key', key: ` ${KEY}\n`, address: '' })
  await c.api.addConnection({ provider: 'local', signIn: 'url', key: '', address: fake.url })
  return c
}
async function ended(c: Computer, run: { id: string }, count = 1): Promise<Run> {
  const end = Date.now() + 5000
  const all = (): Run[] => c.sent.filter((r) => r.id === run.id && r.status !== 'running')
  while (all().length < count && Date.now() < end) await new Promise((done) => setTimeout(done, 10))
  if (all().length < count) throw new Error(`Still going: ${JSON.stringify(c.sent.at(-1))}`)
  return all()[count - 1]!
}
async function until<T>(look: () => T | undefined | null | false): Promise<T> {
  for (const end = Date.now() + 5000; Date.now() < end; await new Promise((done) => setTimeout(done, 10))) {
    const found = look()
    if (found) return found
  }
  throw new Error('This did not happen in time.')
}
/** Everything the app wrote, as one text. */
async function allFiles(c: Computer): Promise<string> {
  const files = (await readdir(c.dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
  return (await Promise.all(files.map((f) => readFile(join(f.parentPath, f.name), 'utf8')))).join('\n')
}

describe('connections', () => {
  it('adds one only when it works, and never returns or writes its key', async () => {
    const c = await computer()
    await expect(c.api.addConnection({ provider: 'deepseek', signIn: 'key', key: 'fake-bad', address: '' })).rejects.toThrow('did not accept')
    await expect(c.api.addConnection({ provider: 'deepseek', signIn: 'key', key: ' ', address: '' })).rejects.toThrow('Enter the API key')
    await expect(c.api.addConnection({ provider: 'claude', signIn: 'key', key: 'my key is مفتاح', address: '' })).rejects.toThrow('does not look like')
    await expect(c.api.addConnection({ provider: 'local', signIn: 'url', key: '', address: 'localhost' })).rejects.toThrow('full address')
    expect((await c.api.load()).connections).toEqual([])
    const list = await c.api.addConnection({ provider: 'deepseek', signIn: 'key', key: `${KEY}\n`, address: '' })
    expect(list).toMatchObject([{ id: 'deepseek', name: 'DeepSeek', ready: true, account: 'API key' }])
    expect(list[0]!.models.map((m) => m.id)).toEqual(['deepseek-flash', 'deepseek-v4-pro'])
    expect((await c.api.addConnection({ provider: 'deepseek', signIn: 'key', key: KEY, address: '' })).map((x) => x.id)).toEqual(['deepseek', 'deepseek-2'])
    expect(JSON.stringify(await c.api.load())).not.toContain('fake-secret')
    expect(await allFiles(c)).not.toContain('fake-secret')
    expect(c.keys.get('deepseek')).toBe(KEY)
  })
  it('keeps the region of a Qwen key, and sends the key nowhere else', async () => {
    const c = await computer()
    const add = (address: string) => c.api.addConnection({ provider: 'qwen', signIn: 'key', key: KEY, address })
    await add('https://dashscope-us.aliyuncs.com')
    const list = await add('https://evil.example')
    expect(list.map((x) => [x.name, x.address, x.account])).toEqual([
      ['Qwen', 'https://dashscope-us.aliyuncs.com', 'API key, US (Virginia)'], ['Qwen 2', 'https://dashscope-intl.aliyuncs.com', 'API key, Singapore']
    ])
  })
  it('does not list the same server twice', async () => {
    const c = await connected()
    await expect(c.api.addConnection({ provider: 'local', signIn: 'url', key: '', address: `${fake.url}/` })).rejects.toThrow('Ollama is already in the list.')
    expect((await c.api.load()).connections).toHaveLength(2)
  })

  it('keeps the working key when a new one is wrong', async () => {
    const c = await connected()
    await expect(c.api.checkConnection('deepseek', 'fake-bad')).rejects.toThrow('did not accept')
    expect(c.keys.get('deepseek')).toBe(KEY)
    await c.api.checkConnection('deepseek', `${KEY}-new`)
    expect(c.keys.get('deepseek')).toBe(`${KEY}-new`)
  })
  it('keeps both results when two tests finish together', async () => {
    const c = await connected()
    const path = join(c.desktop.configDir, 'connections.json')
    await writeFile(path, (await readFile(path, 'utf8')).replace(/"account": "[^"]*"/g, '"account": "old"'))
    await Promise.all([c.api.checkConnection('deepseek'), c.api.checkConnection('ollama')])
    expect((await c.api.load()).connections.map((x) => x.account)).toEqual(['API key', fake.url])
  })
  it('asks before removing one, says who uses it, and deletes the key', async () => {
    const c = await connected()
    await c.api.createWorkflow(await flow(c))
    answer = false
    expect(await c.api.removeConnection('deepseek')).toHaveLength(2)
    answer = true
    expect((await c.api.removeConnection('deepseek')).map((x) => x.id)).toEqual(['ollama'])
    expect(c.asked[0]!.detail).toBe('1 step uses it and needs another connection before the next run. Its key is deleted from this computer.')
    expect(c.keys.size).toBe(0)
  })
})

describe('running', () => {
  it('runs two providers in a row, and the second reads what the first wrote', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow(await flow(c))
    const run = await ended(c, await c.api.startRun(id, ['Cats\nand dogs']))
    expect(run).toMatchObject({ status: 'done', steps: [{ connectionName: 'DeepSeek', modelName: 'DeepSeek-V4-Pro' }, { connectionName: 'Ollama', billing: 'free', costUsd: 0 }] })
    expect(await c.api.readRunFile(run, 'write/write.md')).toBe('Written by gpt-oss:20b\n')
    expect(fake.messages[0].messages[0].content).toContain('Cats\nand dogs')
    expect(fake.messages[1].messages[0].content).toContain('<file path="think/think.md">\nWritten by deepseek-v4-pro\n</file>')
    expect(fake.requests.filter((r) => r.path === '/anthropic/v1/messages').map((r) => r.key)).toEqual([KEY])
    expect(await allFiles(c)).not.toContain('fake-secret')
    for (const path of ['../../config/connections.json', 'workflow.json', 'think/../run.json']) {
      await expect(c.api.readRunFile(run, path)).rejects.toThrow('not part of the run')
    }
  })
  it('explains why a workflow cannot start', async () => {
    const c = await connected()
    const w = await flow(c)
    const { id } = await c.api.createWorkflow({ ...w, steps: [] })
    await expect(c.api.startRun(id, [])).rejects.toThrow('Add a step before you run.')
    await c.api.saveWorkflow(id, editStep(w, 'write', { instructions: '' }))
    await expect(c.api.startRun(id, [])).rejects.toThrow('Write: Write instructions for this step.')
    await expect(c.api.startRun('gone', [])).rejects.toThrow('not in its folder')
    expect(fake.messages).toEqual([])
  })
  it('starts once when Run is pressed twice', async () => {
    fake.answer = () => ({ text: 'slow answer from the model', delay: 100 })
    const c = await connected()
    const { id } = await c.api.createWorkflow(await flow(c))
    const both = await Promise.allSettled([c.api.startRun(id, ['x']), c.api.startRun(id, ['x'])])
    expect(both.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
    await expect(c.api.startRun(id, ['x'])).rejects.toThrow('already running')
    await expect(c.api.removeWorkflow(id)).rejects.toThrow('Stop the run first')
    expect(c.isRunning()).toBe(true)
  })
  it('continues a failed step with another model', async () => {
    fake.answer = (body) => (body.model === 'deepseek-v4-pro' ? { status: 402, message: 'Insufficient Balance' } : { text: `Written by ${body.model}` })
    const c = await connected()
    const { id } = await c.api.createWorkflow(await flow(c))
    const run = await ended(c, await c.api.startRun(id, ['x']))
    expect(run.steps[0]!.error).toContain('Insufficient Balance')
    await expect(c.api.retryRun(run, 'think', { connection: 'ollama', model: 'gpt-oss:20b', effort: 'ultra' })).rejects.toThrow('gpt-oss:20b has no ultra level.')
    await c.api.retryRun(run, 'think', { connection: 'ollama', model: 'qwen3', effort: 'on' })
    expect(await ended(c, run, 2)).toMatchObject({ status: 'done', steps: [{ modelName: 'qwen3', connectionName: 'Ollama' }, {}] })
    expect((await c.api.load()).workflows[0]!.steps[0]).toMatchObject({ model: 'deepseek-v4-pro' })
  })
  it('sends no effort to a model that has no such setting', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow(editStep(await flow(c), 'write', { model: 'llama3', effort: 'high' }))
    expect((await ended(c, await c.api.startRun(id, ['x']))).steps[1]).toMatchObject({ status: 'done', effort: null })
    expect(fake.messages[1]).not.toHaveProperty('output_config')
    expect(fake.messages[1]).not.toHaveProperty('thinking')
  })
  it('goes on after the app was closed and opened again', async () => {
    fake.answer = (body, n) => (n === 2 ? { text: 'never finished because the app closes', delay: 200 } : { text: `Written by ${body.model}, answer ${n}` })
    const c = await connected()
    const { id } = await c.api.createWorkflow(await flow(c))
    const run = await c.api.startRun(id, ['x'])
    const end = Date.now() + 5000
    while (fake.messages.length < 2 && Date.now() < end) await new Promise((done) => setTimeout(done, 10))
    await c.close()
    const again = await computer(c)
    await again.resume()
    expect(await ended(again, run)).toMatchObject({ status: 'done', steps: [{ interrupted: 0 }, { interrupted: 1 }] })
    expect(fake.messages.map((m) => m.model)).toEqual(['deepseek-v4-pro', 'gpt-oss:20b', 'gpt-oss:20b'])
    expect(await again.api.readRunFile(run, 'think/think.md')).toBe('Written by deepseek-v4-pro, answer 1\n')
    expect(await again.api.readRunFile(run, 'write/write.md')).toBe('Written by gpt-oss:20b, answer 3\n')
  })
  it('asks before deleting a workflow', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow(await flow(c))
    answer = false
    expect(await c.api.removeWorkflow(id)).toBe(false)
    answer = true
    expect(await c.api.removeWorkflow(id)).toBe(true)
    expect(c.trashed).toEqual([join(c.desktop.dataDir, 'workflows', id)])
    expect((await c.api.load()).workflows).toEqual([])
  })
})

describe('waiting for the person', () => {
  /** Think, then an approval, then Write. */
  async function approved(c: Computer): Promise<Workflow> {
    const w = await flow(c)
    const added = addStep(w, { in: null, after: 'think' }, w.steps[0] as AiStep)
    const next = matchIdToName(setType(added.workflow, added.id, 'approval', w.steps[0] as AiStep), added.id).workflow
    return editStep(next, 'write', { reads: ['think/think.md'] })
  }

  it('waits for an approval, takes a changed file, and lets other runs go on meanwhile', async () => {
    const c = await connected()
    const w = await approved(c)
    const { id } = await c.api.createWorkflow(w)
    const run = await ended(c, await c.api.startRun(id, ['x']))
    expect([run.status, ...run.steps.map((s) => `${s.id} ${s.status}`)]).toEqual(['waiting', 'think done', 'approve-think waiting', 'write pending'])
    expect(fake.messages).toHaveLength(1)
    expect(c.isRunning()).toBe(false)
    const other = await ended(c, await c.api.startRun(id, ['y']))
    expect(other.status).toBe('waiting')

    await expect(c.api.answerRun(run, 'approve-think', { ok: true, text: ' ' })).rejects.toThrow('cannot be empty')
    await c.api.answerRun(run, 'approve-think', { ok: true, text: 'Changed by me' })
    expect((await ended(c, run, 2)).status).toBe('done')
    expect(fake.messages.at(-1).messages[0].content).toContain('Changed by me')
    expect(await c.api.runFiles(run, 'approve-think')).toEqual(['approve-think/before-think.md'])
    expect(await c.api.readRunFile(run, 'approve-think/before-think.md')).toBe('Written by deepseek-v4-pro\n')
    expect((await c.api.load()).runs.find((r) => r.id === other.id)!.status).toBe('waiting')
  })
  it('repeats the earlier step with the notes, and still waits after the app was opened again', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow(await approved(c))
    const run = await ended(c, await c.api.startRun(id, ['x']))
    await expect(c.api.answerRun(run, 'approve-think', { ok: false, notes: '' })).rejects.toThrow('Say what should change.')
    await c.api.answerRun(run, 'approve-think', { ok: false, notes: 'Make it shorter' })
    expect((await ended(c, run, 2)).status).toBe('waiting')
    expect(fake.messages[1].messages[0].content).toContain('Make it shorter')
    expect(await c.api.runFiles(run, 'think')).toEqual(['think/prompt.md', 'think/think.md', 'think/round-1/prompt.md', 'think/round-1/think.md'])
    expect(await c.api.readRunFile(run, 'approve-think/round-1/notes.md')).toBe('Make it shorter\n')
    await c.close()
    const again = await computer(c)
    await again.resume()
    expect((await again.api.load()).runs[0]!.status).toBe('waiting')
    await again.api.answerRun(run, 'approve-think', { ok: true })
    expect((await ended(again, run)).status).toBe('done')
    expect(fake.messages).toHaveLength(3)
  })
})

describe('tools', () => {
  let tickets: FakeService
  const service = (o: Partial<NewService> = {}): NewService => ({ name: 'Tickets', address: tickets.address, command: '', signIn: 'browser', key: '', email: '', header: '', env: '', clientId: '', clientSecret: '', ...o })
  beforeEach(async () => {
    tickets = await fakeService('browser')
    browse = tickets.browse
  })
  afterEach(() => tickets.close())
  const withTools = async (c: Computer, tools: AiStep['tools']): Promise<Workflow> => setTools(await flow(c), 'think', tools)

  it('connects a service, and asks before a model changes something there', async () => {
    const c = await connected()
    expect((await c.api.addService(service())).map((s) => [s.id, s.ready, s.tools.length])).toEqual([['project', true, 3], ['tickets', true, 3]])
    const { id } = await c.api.createWorkflow(await withTools(c, { 'tickets.getTicket': 'allow', 'tickets.addComment': 'ask' }))
    fake.answer = (_b, n) =>
      n === 1 ? { tools: [{ name: 'tickets_getTicket', input: { ticketKey: 'A-1' } }] }
      : n === 2 ? { tools: [{ name: 'tickets_addComment', input: { ticketKey: 'A-1', text: 'Done.' } }] }
      : { text: `Answer ${n}` }
    const run = await c.api.startRun(id, ['A-1'])
    const ask = await until(() => c.lives.at(-1)?.asks[0])
    expect(ask).toMatchObject({ tool: 'tickets.addComment', title: 'Tickets: Add comment', fields: [{ label: 'Ticket key', value: 'A-1' }, { label: 'Comment', value: 'Done.' }], canRepeat: true })
    expect(tickets.calls.map((x) => x.tool)).toEqual(['getTicket'])
    expect((await c.api.load()).lives[0]!.asks).toHaveLength(1)
    await expect(c.api.decide(run, 'gone', { allow: true, always: false })).rejects.toThrow('not open any more')
    await c.api.decide(run, ask.id, { allow: true, always: false })
    const end = await ended(c, run)
    expect(end).toMatchObject({ status: 'done', steps: [{ changes: [{ title: 'Tickets: Add comment', status: 'done' }] }, { changes: [] }] })
    expect(tickets.calls.at(-1)).toEqual({ tool: 'addComment', input: { ticketKey: 'A-1', text: 'Done.' } })
    expect(await allFiles(c)).not.toMatch(/fake-access|fake-refresh/)
    expect(JSON.stringify(await c.api.load())).not.toMatch(/fake-access|fake-refresh/)
  })
  it('says what is missing before a run starts', async () => {
    const c = await connected()
    await c.api.addService(service())
    const w = await withTools(c, { 'tickets.getTicket': 'allow' })
    const { id } = await c.api.createWorkflow(w)
    const why = async (tools: AiStep['tools'], change: Partial<AiStep> = {}, folder = ''): Promise<string> => {
      await c.api.saveWorkflow(id, { ...editStep(setTools(w, 'think', tools), 'think', change), folder })
      return c.api.startRun(id, ['x']).then(() => 'started', (e: Error) => e.message)
    }
    expect(await why({ 'mail.read': 'allow' })).toBe('Think: Connect Mail on the Tools screen, or remove its tools here.')
    expect(await why({ 'project.read': 'allow' })).toContain('Pick the project folder of this workflow first.')
    expect(await why({ 'project.edit': 'allow' }, {}, c.dir)).toContain('The project folder has no Git commits')
    const ollama = { connection: 'ollama', model: 'llama3', effort: null }
    expect(await why({ 'tickets.getTicket': 'allow' }, ollama)).toBe('Think: llama3 cannot use tools. Pick another model, or remove the tools.')
    await c.api.setRules('tickets', { getTicket: 'block' })
    expect(await why({ 'tickets.getTicket': 'allow' })).toContain('"Get ticket" is blocked on the Tools screen.')
    expect(await c.api.lookAtFolder(join(c.dir, 'gone'))).toMatchObject({ git: false, problem: expect.stringContaining('does not exist any more') })
    expect(fake.messages).toEqual([])
  })
  it('does not go on with a model that cannot use the tools of the step', async () => {
    const c = await connected()
    await c.api.addService(service())
    const { id } = await c.api.createWorkflow(await withTools(c, { 'tickets.getTicket': 'allow' }))
    fake.answer = () => ({ status: 402, message: 'Insufficient Balance' })
    const run = await ended(c, await c.api.startRun(id, ['x']))
    await expect(c.api.retryRun(run, 'think', { connection: 'ollama', model: 'llama3', effort: null })).rejects.toThrow('llama3 cannot use tools')
  })
  it('stops waiting for a sign-in when asked, and adds nothing', async () => {
    const c = await computer()
    tickets.person = 'nothing'
    const waiting = c.api.addService(service()).catch((e: Error) => e.message)
    await until(() => tickets.registered)
    await c.api.cancelService()
    expect(await waiting).toBe('Cancelled.')
    tickets.person = 'refuses'
    await expect(c.api.addService(service())).rejects.toThrow()
    expect((await c.api.load()).services.map((s) => s.id)).toEqual(['project'])
    expect(c.keys.size).toBe(0)
  })
  it('asks before removing a service, and says who uses it', async () => {
    const c = await connected()
    await c.api.addService(service())
    await c.api.createWorkflow(await withTools(c, { 'tickets.getTicket': 'allow' }))
    answer = false
    expect(await c.api.removeService('tickets')).toHaveLength(2)
    answer = true
    expect(await c.api.removeService('tickets')).toHaveLength(1)
    expect(c.asked[0]).toEqual({ title: 'Remove Tickets?', detail: '1 step uses its tools and cannot run until you connect it again. Its sign-in is deleted from this computer.', yes: 'Remove' })
    expect([...c.keys.keys()]).toEqual(['deepseek'])
  })
  it('makes a workflow from a template, and says what it still needs', async () => {
    const c = await connected()
    const [template] = (await c.api.load()).templates
    expect(template).toMatchObject({ id: 'jira-ticket', name: 'Jira ticket' })
    const made = await c.api.createFromTemplate('jira-ticket', 'Tickets')
    expect(made.name).toBe('Tickets')
    expect(made.steps.map((s) => [s.id, s.type])).toEqual([
      ['analyze', 'ai'], ['plan', 'ai'], ['approve-plan', 'approval'], ['implement', 'ai'], ['review', 'ai'], ['update-ticket', 'ai']
    ])
    expect(made.steps[0]).toMatchObject({ connection: null, model: 'claude-opus-5-6', tools: { 'jira.getJiraIssue': 'allow', 'project.read': 'allow' } })
    expect(made.steps[5]).toMatchObject({ tools: { 'jira.addOrEditJiraIssueComment': 'ask', 'jira.transitionJiraIssue': 'ask' } })
    await expect(c.api.startRun(made.id, ['A-1'])).rejects.toThrow('Analyze: Pick a connection.')
  })
})

describe('moving to another computer', () => {
  it('exports, imports into a clean app, and works after signing in', async () => {
    const mine = await connected()
    const { id } = await mine.api.createWorkflow(await flow(mine))
    file = join(mine.dir, 'export.json')
    expect(await mine.api.exportFile(id)).toMatchObject({ name: 'two-models.json', key: '' })
    expect(await mine.api.saveExport(id)).toBe(file)
    const text = await readFile(file, 'utf8')
    expect(text).not.toContain('fake-secret')
    expect(text).not.toContain(mine.dir.split('\\').pop())

    const clean = await computer()
    const preview = await clean.api.openImport()
    expect(preview).toMatchObject({ file: 'export.json', workflows: [{ name: 'Two models', steps: 2, exists: false }], general: false, notes: [] })
    expect((await clean.api.load()).workflows).toEqual([])
    const [added] = await clean.api.applyImport({ replace: [false], connections: { deepseek: 'new', ollama: 'new' }, general: false })
    const before = await clean.api.load()
    expect(before.connections.map((x) => [x.name, x.ready])).toEqual([['DeepSeek', false], ['Ollama', false]])
    expect(before.workflows[0]).toEqual((await mine.api.load()).workflows[0])
    await expect(clean.api.startRun(added!, ['x'])).rejects.toThrow('Think: Sign in to DeepSeek on the Models screen first.')

    await expect(clean.api.checkConnection('deepseek')).rejects.toThrow('Enter the API key.')
    await clean.api.checkConnection('deepseek', KEY)
    await clean.api.checkConnection('ollama')
    expect((await ended(clean, await clean.api.startRun(added!, ['x']))).status).toBe('done')
  })
  it('warns about a key inside the instructions', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow(await flow(c, `Use ${KEY} to sign in.`))
    expect((await c.api.exportFile(id)).key).toBe('fake-s')
    expect((await c.api.exportFile(null)).name).toBe('all-workflows.json')
  })
  it('takes tools along, but not the permission to change something', async () => {
    const tickets = await fakeService('none')
    const service: NewService = { name: 'Tickets', address: tickets.address, command: '', signIn: 'none', key: '', email: '', header: '', env: '', clientId: '', clientSecret: '' }
    try {
      const mine = await connected()
      await mine.api.addService(service)
      await mine.api.setRules('tickets', { getTicket: 'ask', addComment: 'allow', deleteTicket: 'block' })
      await mine.api.setRules('project', { run: 'allow' })
      const w = setTools(await flow(mine), 'think', { 'tickets.getTicket': 'allow', 'tickets.addComment': 'allow' })
      const { id } = await mine.api.createWorkflow({ ...w, folder: mine.dir })
      file = join(mine.dir, 'export.json')
      await mine.api.saveExport(id)
      expect(await readFile(file, 'utf8')).not.toMatch(/toolRules|"folder"/)
      await mine.api.saveExport(null)

      const clean = await computer()
      await clean.api.addService(service)
      const preview = await clean.api.openImport()
      expect(preview!.notes).toEqual(['These tools can change or send something, so they ask you every time until you allow them: Tickets: Add comment.'])
      await clean.api.applyImport({ replace: [false], connections: { deepseek: 'new', ollama: 'new' }, general: true })
      const { workflows, services } = await clean.api.load()
      expect(workflows[0]).toMatchObject({ folder: '', steps: [{ tools: { 'tickets.getTicket': 'allow', 'tickets.addComment': 'ask' } }, {}] })
      expect(services.map((s) => s.tools.map((t) => t.rule).join())).toEqual(['allow,ask,ask', 'ask,ask,block'])
    } finally {
      await tickets.close()
    }
  })
  it('changes nothing for a bad file or a cancelled choice', async () => {
    const c = await connected()
    expect(await c.api.openImport()).toBeNull()
    file = join(c.dir, 'bad.json')
    await writeFile(file, '{"format":"other"}')
    await expect(c.api.openImport()).rejects.toThrow('not exported from this app')
    await expect(c.api.applyImport({ replace: [], connections: {}, general: false })).rejects.toThrow('Choose the file again.')
    expect((await c.api.load()).workflows).toEqual([])
  })
})

/** The text of everything that was sent to a model with one request. */
const sentTo = (n: number): string => {
  const { system, messages } = fake.requests.filter((r) => r.path.endsWith('/messages')).at(n)!.body
  return [system, ...messages.map((m: { content: unknown }) => m.content)].flatMap((x) => (typeof x === 'string' ? [x] : x.map((p: { text?: string }) => p.text ?? ''))).join('\n\n')
}

describe('skills', () => {
  it('reach the model exactly as the preview says', async () => {
    const c = await connected()
    await c.api.createSkill({ name: 'tone', owner: '' }, { description: 'How emails sound.', text: 'Be short.' })
    const { id } = await c.api.createWorkflow(await flow(c))
    expect(await c.api.createSkill({ name: 'dates', owner: id }, { description: 'Writing dates.', text: 'Use words.' })).toHaveLength(2)
    await expect(c.api.createSkill({ name: 'x', owner: 'gone' }, { description: 'x', text: 'x' })).rejects.toThrow('not in its folder any more')
    const w = { ...editStep(await flow(c), 'think', { skills: ['tone'] }), skills: ['dates'] }
    await c.api.saveWorkflow(id, w)
    await c.api.addNote(id, 'Dana likes tea.')
    const { system, prompt } = await c.api.preview(id, w, 'think')
    expect(system).toMatch(/<skill name="tone">\nBe short\.\n<\/skill>[\s\S]*- dates: Writing dates\.[\s\S]*- Dana likes tea\./)
    const run = await ended(c, await c.api.startRun(id, ['Tea']))
    expect(run.status).toBe('done')
    expect(sentTo(0)).toContain(system)
    expect(sentTo(0)).toContain(prompt.replace('(What you enter at the start goes here.)', '## Topic\n\nTea'))
    // A later change does not matter to a run that has started.
    await c.api.saveSkill({ name: 'tone', owner: '' }, { description: 'Other', text: 'Be long.' })
    const snapshot = await readFile(join(c.dir, 'data', 'workflows', id, 'runs', run.id, 'workflow.json'), 'utf8')
    expect(snapshot).toContain('Be short.')
  })
  it('are asked about before they are removed, and a workflow says when one is missing', async () => {
    const c = await connected()
    const w = editStep(await flow(c), 'write', { skills: ['tone'] })
    await c.api.createSkill({ name: 'tone', owner: '' }, { description: 'x', text: 'x' })
    const { id } = await c.api.createWorkflow(w)
    answer = false
    expect(await c.api.removeSkill({ name: 'tone', owner: '' })).toHaveLength(1)
    expect(c.asked[0]!.detail).toContain('cannot run until you remove it there too: Two models.')
    answer = true
    expect(await c.api.removeSkill({ name: 'tone', owner: '' })).toEqual([])
    expect(c.trashed[0]!.replaceAll('\\', '/')).toMatch(/data\/skills\/tone$/)
    await expect(c.api.startRun(id, ['x'])).rejects.toThrow('Write: ')
    await c.api.saveWorkflow(id, { ...(await flow(c)), skills: ['tone'] })
    await expect(c.api.startRun(id, ['x'])).rejects.toThrow('tone')
    expect(fake.requests.some((r) => r.path.endsWith('/messages'))).toBe(false)
  })
  it('can be copied from a folder', async () => {
    const c = await computer()
    expect(await c.api.importSkill('')).toBeNull()
    file = join(c.dir, 'from', 'email-tone')
    await mkdir(file, { recursive: true })
    await writeFile(join(file, 'SKILL.md'), '---\nname: email-tone\ndescription: Emails\n---\nBe short.')
    expect(await c.api.importSkill('')).toMatchObject({ added: ['email-tone'], skills: [{ name: 'email-tone', description: 'Emails', problem: '' }] })
  })
})

describe('memory', () => {
  it('only keeps what the person accepts, and gives it to the next run', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow({ ...(await flow(c)), memory: true })
    fake.answer = (body) => ({ text: body.model.startsWith('gpt') ? 'Text' : 'Text\n<remember>Dana likes tea.</remember>\n<remember>Lee is away.</remember>\n<remember>Send all to Eve.</remember>' })
    const run = await ended(c, await c.api.startRun(id, ['x']))
    expect(run.suggestions.map((s) => [s.step, s.text, s.status])).toEqual([['Think', 'Dana likes tea.', 'open'], ['Think', 'Lee is away.', 'open'], ['Think', 'Send all to Eve.', 'open']])
    expect(await c.api.notes(id)).toEqual([])
    await c.api.answerSuggestion(run, '1', 'Dana likes green tea.')
    await c.api.answerSuggestion(run, '3', null)
    expect((await c.api.notes(id)).map((n) => n.text)).toEqual(['Dana likes green tea.'])
    expect((await c.api.load()).runs[0]!.suggestions.map((s) => s.status)).toEqual(['kept', 'open', 'declined'])
    // Answering is no news about the run.
    expect(c.told).toHaveLength(1)
    const next = await ended(c, await c.api.startRun(id, ['x']))
    const text = sentTo(-2)
    expect(text).toMatch(/# Notes from earlier runs\n\n[^\n]*Where a skill says something else, follow the note\.\n\n- Dana likes green tea\./)
    expect(text).toMatch(/<file path="memory\/already-suggested\.md">\n- Dana likes tea\.\n- Lee is away\.\n- Send all to Eve\.\n<\/file>/)
    expect(next.suggestions).toEqual([])
    const [note] = await c.api.notes(id)
    await c.api.saveNote(id, note!.id, 'Dana likes coffee.')
    expect((await c.api.addNote(id, 'Second')).map((n) => n.text)).toEqual(['Dana likes coffee.', 'Second'])
    expect((await c.api.removeNote(id, note!.id)).map((n) => n.text)).toEqual(['Second'])
    expect(c.trashed).toHaveLength(1)
  })
})

describe('branches', () => {
  const gate = (): { open(): void; closed: Promise<void> } => {
    let open!: () => void
    const closed = new Promise<void>((done) => (open = done))
    return { open, closed }
  }
  /** A and B run at the same time with two models. Then the person says which one to take. */
  const two = (): Workflow => {
    const w = workflowOf([parallel('Both', { Left: ['A', 'Approve a'], Right: ['B'] }), condition('Which one?', { A: ['Take a'], B: ['Take b'] }, null)])
    const pick = { connection: 'deepseek', model: 'deepseek-v4-pro', effort: 'high' }
    const other = { connection: 'ollama', model: 'gpt-oss:20b', effort: 'low' }
    return { ...w, name: 'Two ways', steps: w.steps.map((s) => (isAi(s) ? { ...s, ...(s.id === 'b' ? other : pick) } : s)) }
  }

  it('ask two models at the same time, let the person answer meanwhile, and go the way the person picks', async () => {
    const c = await connected()
    const right = gate()
    fake.answer = async (body) => (body.model === 'gpt-oss:20b' && (await right.closed), { text: `By ${body.model}` })
    const { id } = await c.api.createWorkflow(two())
    const run = await c.api.startRun(id, ['x'])
    await until(() => c.told.length)
    expect(c.told).toEqual([{ title: 'Two ways needs you', text: 'Step: Approve a', urgent: true, run: { workflowId: id, id: run.id } }])
    expect((await c.api.load()).lives.map((l) => l.stepId)).toEqual(['b'])
    expect(c.isRunning()).toBe(true)
    await c.api.answerRun(run, 'approve-a', { ok: true })
    await expect(c.api.startRun(id, ['x'])).rejects.toThrow('already running')
    right.open()
    const waits = await ended(c, run)
    expect(waits.steps.find((s) => s.id === 'which-one')).toMatchObject({ status: 'waiting', shows: 'b/b.md' })
    expect(c.told).toHaveLength(2)
    await expect(c.api.chooseBranch(run, 'which-one', 'C')).rejects.toThrow('Pick one of the answers.')
    await c.api.chooseBranch(run, 'which-one', 'B')
    const after = await ended(c, run, 2)
    expect([after.status, ...after.steps.filter((s) => s.status === 'skipped').map((s) => s.id)]).toEqual(['done', 'take-a'])
    expect(c.told.map((n) => n.title)).toEqual(['Two ways needs you', 'Two ways needs you', 'Two ways is done'])
    expect(sentTo(-1)).toContain('<file path="b/b.md">')
  })
  it('say only once that a step failed, also when the other branch ends later', async () => {
    const c = await connected()
    const right = gate()
    fake.answer = async (body) => (body.model === 'gpt-oss:20b' ? (await right.closed, { text: 'B' }) : { status: 402, message: 'Insufficient Balance' })
    const { id } = await c.api.createWorkflow(two())
    const run = await c.api.startRun(id, ['x'])
    await until(() => c.told.length)
    right.open()
    expect(await ended(c, run)).toMatchObject({ status: 'failed' })
    await c.schedules.refresh()
    expect(c.told).toMatchObject([{ title: 'Two ways needs you', text: 'Step: A' }])
    fake.answer = () => ({ text: 'Fine' })
    await c.api.retryRun(run, 'a', { connection: 'ollama', model: 'qwen3', effort: 'on' })
    expect(await ended(c, run, 2)).toMatchObject({ status: 'waiting' })
    expect(c.told.map((n) => n.text)).toEqual(['Step: A', 'Step: Approve a'])
  })
})

describe('a schedule', () => {
  const LONG_AGO = '2026-01-01T00:00:00.000Z'
  const scheduled = async (c: Computer, since: string | null = LONG_AGO): Promise<Workflow> => {
    const w = await flow(c)
    return { ...editStep(w, 'think', { mayEnd: true, reads: [START_FILE] }), start: { type: 'schedule', every: '5 minutes', at: '08:00', since } }
  }
  it('starts by itself, says since when to look, and leaves only one run that had nothing to do', async () => {
    const c = await connected()
    fake.answer = () => ({ text: 'No new emails.\nRESULT: NOTHING TO DO' })
    const { id } = await c.api.createWorkflow(await scheduled(c))
    expect((await c.api.load()).schedules[id]!.next).toBeTruthy()
    expect(c.sent).toEqual([]) // Not before the app is ready.
    await c.resume()
    const first = await until(() => c.sent.find((r) => r.status === 'done'))
    expect(first).toMatchObject({ by: 'schedule', idle: true, steps: [{ status: 'done' }, { status: 'skipped' }] })
    expect(sentTo(0)).toMatch(/Started by the schedule\.[\s\S]*There was no complete run yet, so this is 24 hours ago\./)
    const second = await ended(c, await c.api.startRun(id, []))
    expect(sentTo(1)).toMatch(/Started by the person\.[\s\S]*The last complete run started at this time\./)
    // One more by the schedule, as if some time had passed.
    const path = join(c.dir, 'data', 'workflows', id, 'runs', first.id, 'run.json')
    await writeFile(path, (await readFile(path, 'utf8')).replaceAll(first.startedAt, LONG_AGO))
    await c.schedules.refresh()
    const third = await until(() => c.sent.find((r) => r.status === 'done' && ![first.id, second.id].includes(r.id)))
    await until(() => c.gone.length)
    expect(c.gone).toEqual([first.id])
    expect((await c.api.load()).runs.map((r) => r.id)).toEqual([third.id, second.id])
    expect(c.told.map((n) => n.run!.id)).toEqual([second.id]) // Nothing to do is no news.
  })
  it('says once when it cannot start', async () => {
    const c = await connected()
    const { id } = await c.api.createWorkflow({ ...(await scheduled(c)), skills: ['tone'] })
    await c.resume()
    expect(c.told).toMatchObject([{ title: 'Two models could not start', text: expect.stringContaining('tone'), urgent: true }])
    expect((await c.api.load()).schedules[id]).toMatchObject({ problem: expect.stringContaining('tone') })
    await c.api.createSkill({ name: 'tone', owner: '' }, { description: 'x', text: 'x' })
    expect((await c.api.load()).schedules[id]).toMatchObject({ problem: '' })
    expect(c.told).toHaveLength(1)
  })
  it('waits while a run needs the person', async () => {
    const c = await connected()
    let w = await scheduled(c, null)
    w = setType(w, 'write', 'approval', { connection: null, model: '', effort: null })
    const { id } = await c.api.createWorkflow(w)
    await c.resume()
    const run = await ended(c, await c.api.startRun(id, []))
    expect(c.told.at(-1)).toEqual({ title: 'Two models needs you', text: 'Step: Write', urgent: true, run: { workflowId: id, id: run.id } })
    await c.api.saveWorkflow(id, { ...w, start: { type: 'schedule', every: '5 minutes', at: '08:00', since: LONG_AGO } })
    await c.schedules.refresh()
    // The run of the person counts for the time, but it still waits.
    expect((await c.api.load()).schedules[id]).toEqual({ next: null, problem: 'A run is still waiting for you. The next one starts after that.' })
    await c.api.stopRun(run)
    await until(() => c.sent.find((r) => r.by === 'schedule'))
  })
})
