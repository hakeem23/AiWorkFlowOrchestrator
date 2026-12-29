import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Hooks, Workbench } from '../src/engine/runner'
import { PRESETS } from '../src/gateway/presets'
import { isSending, lookAt, openProject, removeCopy } from '../src/gateway/project'
import { serve } from '../src/gateway/server'
import { Services } from '../src/gateway/services'
import { openWorkbench } from '../src/gateway/workbench'
import type { Decision, Run } from '../src/shared/run'
import type { NewService, ServiceView } from '../src/shared/tool'
import type { AiStep, Workflow } from '../src/shared/workflow'
import type { Secrets } from '../src/store/settings'
import { TOOLS, fakeService, type FakeService } from './fake-service'
import { step, watch } from './hooks'

let dir: string
let secrets: Map<string, string>
let services: Services
let fake: FakeService
const none = new AbortController().signal
const closing: (() => Promise<void>)[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aiwf-gate-'))
  secrets = new Map()
  const store: Secrets = {
    get: async (id) => secrets.get(id) ?? '',
    set: async (id, key) => void secrets.set(id, key),
    remove: async (id) => void secrets.delete(id)
  }
  services = new Services(dir, store, (url) => fake.browse(url))
})
afterEach(async () => {
  for (const close of closing.splice(0)) await close()
  rmSync(dir, { recursive: true, force: true, maxRetries: 5 })
})

const start = async (...args: Parameters<typeof fakeService>): Promise<FakeService> => {
  fake = await fakeService(...args)
  closing.push(fake.close)
  return fake
}
const input = (o: Partial<NewService> = {}): NewService => ({
  name: 'Tickets', address: fake?.address ?? '', command: '', signIn: 'none', key: '', email: '', header: '', env: '', clientId: '', clientSecret: '', ...o
})
const added = async (o: Partial<NewService> = {}): Promise<ServiceView> => {
  await services.add(input(o), none)
  return (await services.list()).at(-1)!
}
const file = (): string => readFileSync(join(dir, 'tools.json'), 'utf8')

describe('services', () => {
  it('lists the tools of a service, and only allows the ones that read', async () => {
    await start()
    const service = await added()
    expect(service).toMatchObject({ id: 'tickets', name: 'Tickets', ready: true, address: fake.address })
    expect(service.tools.map((t) => [t.name, t.title, t.reads, t.rule])).toEqual([
      ['getTicket', 'Get ticket', true, 'allow'], ['addComment', 'Add comment', false, 'ask'], ['deleteTicket', 'Delete ticket', false, 'ask']
    ])
    expect((await services.list())[0]).toMatchObject({ id: 'project', ready: true })
    expect(fake.sessions.size).toBe(0) // It said goodbye.
  })
  it('signs in through the browser and keeps the sign-in out of the file', async () => {
    await start('browser')
    const { id, ready } = await added({ signIn: 'browser' })
    expect([id, ready, fake.scope]).toEqual(['tickets', true, 'read write delete offline_access'])
    expect(secrets.get('tool:tickets')).toContain('fake-refresh-')
    expect(file()).not.toMatch(/fake-|client-/)
    expect((await services.secretValues()).some((v) => v.startsWith('fake-refresh-'))).toBe(true)
    await services.remove(id)
    expect([secrets.size, (await services.list()).length]).toEqual([0, 1])
  })
  it('asks a known service only for what is needed', async () => {
    await start('browser')
    const { address } = PRESETS.jira!
    PRESETS.jira!.address = fake.address
    try {
      fake.tools = [{ name: 'getJiraIssue' }, { name: 'editJiraIssue' }, { name: 'atlassianUserInfo' }]
      const jira = await added({ preset: 'jira', address: 'http://ignored', signIn: 'browser' })
      expect(jira).toMatchObject({ id: 'jira', name: 'Jira', preset: 'jira' })
      expect(jira.tools.map((t) => t.rule)).toEqual(['allow', 'ask', 'allow'])
      expect(fake.scope).toContain('write:jira:agent-interface')
      expect(fake.scope).not.toContain('delete')
      await expect(added({ preset: 'jira', signIn: 'browser' })).rejects.toThrow('Jira is already in the list.')
    } finally {
      PRESETS.jira!.address = address
    }
  })
  it('adds nothing when the person refuses, cancels, or the service cannot be reached', async () => {
    await start('browser')
    fake.person = 'refuses'
    await expect(added({ signIn: 'browser' })).rejects.toThrow('The sign-in did not work. access_denied')
    fake.person = 'nothing'
    const control = new AbortController()
    setTimeout(() => control.abort(), 100)
    await expect(services.add(input({ signIn: 'browser' }), control.signal)).rejects.toThrow('The sign-in was cancelled.')
    await expect(added({ signIn: 'none' })).rejects.toThrow('Tickets does not accept the sign-in any more')
    await expect(added({ address: 'http://127.0.0.1:9/mcp' })).rejects.toThrow('Could not reach Tickets.')
    await expect(added({ address: fake.address.replace('/mcp', '/other') })).rejects.toThrow('There is no MCP server at the address')
    expect([(await services.list()).length, secrets.size]).toEqual([1, 0])
  })
  it('still works with an older server that breaks when it is asked for its version', async () => {
    await start()
    fake.versions = 500
    expect((await added()).ready).toBe(true)
    fake.versions = 400
    expect((await added()).ready).toBe(true)
  })
  it('sends a key in the way the service wants it', async () => {
    await start({ header: 'Authorization', value: `Basic ${Buffer.from('me@example.com:fake-token').toString('base64')}` })
    expect((await added({ signIn: 'key', key: 'fake-token', email: 'me@example.com' })).ready).toBe(true)
    await start({ header: 'Authorization', value: 'Bearer fake-token' })
    expect((await added({ signIn: 'key', key: 'fake-token' })).id).toBe('tickets-2')
    await start({ header: 'X-Api-Key', value: 'fake-token' })
    expect((await added({ signIn: 'key', key: 'fake-token', header: 'X-Api-Key' })).name).toBe('Tickets 3')
    expect(file()).not.toContain('fake-token')
    await expect(added({ signIn: 'key' })).rejects.toThrow('Enter the key.')
  })
  it('starts a program, and gives it only its own variables', async () => {
    process.env.AIWF_PRIVATE = 'x'
    try {
      const command = `node "${join(import.meta.dirname, 'bin', 'fake-mcp.mjs')}"`
      const { id, tools, address } = await added({ command, env: 'FAKE_TOKEN=fake-token\nOTHER=a=b' })
      expect([tools.map((t) => t.name), address]).toEqual([['see'], undefined])
      expect(file()).not.toContain('fake-token')
      const line = await services.open(id, none)
      const { content } = await line.client.callTool({ name: 'see', arguments: {} })
      await line.close()
      expect(JSON.stringify(content)).toContain('OTHER')
      expect(JSON.stringify(content)).not.toContain('AIWF_PRIVATE')
      await expect(added({ command })).rejects.toThrow('It said: FAKE_TOKEN is missing')
      await expect(added({ command: 'no-such-program-here' })).rejects.toThrow(/did not start as an MCP server.*no-such-program-here|no program called no-such-program-here/s)
    } finally {
      delete process.env.AIWF_PRIVATE
    }
  })
  it('keeps the rules when it looks again, except for a tool that can suddenly change things', async () => {
    await start()
    const { id } = await added()
    await services.setRules(id, { addComment: 'allow', deleteTicket: 'block' })
    await services.setRules('project', { run: 'block' })
    fake.tools = [{ ...TOOLS[0]!, annotations: { readOnlyHint: false } }, TOOLS[1]!, TOOLS[2]!, { name: 'new' }]
    await services.check(id, null, false, none)
    const [own, mine] = await services.list()
    expect(mine!.tools.map((t) => t.rule)).toEqual(['ask', 'allow', 'block', 'ask'])
    expect(own!.tools.map((t) => t.rule)).toEqual(['allow', 'ask', 'block'])
  })
  it('renews a sign-in once, even when several steps need it at the same time', async () => {
    await start('browser')
    const { id } = await added({ signIn: 'browser' })
    fake.access.clear()
    const lines = await Promise.all(Array.from({ length: 4 }, () => services.open(id, none)))
    expect(fake.renewals).toBe(1)
    await Promise.all(lines.map((l) => l.close()))
    fake.access.clear()
    fake.refresh.clear()
    await expect(services.open(id, none)).rejects.toThrow('Sign in again on the Tools screen')
    expect((await services.list())[1]!.ready).toBe(false)
    await services.check(id, null, true, none)
    expect((await services.list())[1]!.ready).toBe(true)
  })
})

const bench = async (tools: AiStep['tools'], hooks: Hooks): Promise<Workbench> => {
  const opened = await openWorkbench(step(tools), services, hooks, () => Promise.reject(new Error('no project')))
  closing.push(opened.close)
  return opened
}

describe('the tools of a step', () => {
  beforeEach(async () => {
    await start()
    await added()
  })

  it('offers only the tools of the step, and passes answers on', async () => {
    const hooks = watch()
    const { tools, call } = await bench({ 'tickets.getTicket': 'allow' }, hooks)
    expect(tools).toEqual([{ name: 'tickets_getTicket', description: 'Reads one ticket.', input: TOOLS[0]!.inputSchema }])
    fake.answer = () => 'Ticket SHOP-1: سؤال'
    expect(await call('tickets_getTicket', { ticketKey: 'SHOP-1' })).toEqual({ text: 'Ticket SHOP-1: سؤال', failed: false })
    expect(await call('tickets_deleteTicket', {})).toEqual({ text: 'There is no tool called tickets_deleteTicket.', failed: true })
    expect(await call('tickets_getTicket', 'x')).toMatchObject({ failed: true })
    expect([fake.calls.length, hooks.asked.length, hooks.changes.length]).toEqual([1, 0, 0])
    expect(hooks.notices).toContain('Using Tickets: Get ticket')
    expect(hooks.logged[0]).toMatchObject(['tool used', { tool: 'tickets.getTicket', input: '{"ticketKey":"SHOP-1"}' }])
  })
  it('shows the person everything first, and sends nothing before the answer', async () => {
    let answer: (d: Decision) => void = () => {}
    const hooks = watch()
    hooks.ask = async (question) => (hooks.asked.push(question), new Promise<Decision>((done) => (answer = done)))
    const { call } = await bench({ 'tickets.addComment': 'ask' }, hooks)
    const work = call('tickets_addComment', { ticketKey: 'SHOP-1', text: 'Fixed.\nPlease test.', extra: { a: 1 } })
    await expect.poll(() => hooks.asked.length).toBe(1)
    expect(hooks.asked[0]).toEqual({
      tool: 'tickets.addComment', title: 'Tickets: Add comment', canRepeat: true,
      fields: [{ label: 'Ticket key', value: 'SHOP-1' }, { label: 'Comment', value: 'Fixed.\nPlease test.', name: 'text' }, { label: 'Extra', value: '{\n  "a": 1\n}' }]
    })
    expect(fake.calls).toEqual([])
    answer({ allow: true, always: false })
    expect(await work).toEqual({ text: 'ok', failed: false })
    expect(hooks.changes).toMatchObject([{ title: 'Tickets: Add comment', detail: 'Ticket key: SHOP-1 · Comment: Fixed. Please test. · Extra: { "a": 1 }', status: 'done' }])
  })
  it('tells the model why the person said no', async () => {
    const hooks = watch(() => ({ allow: false, reason: 'Wrong ticket' }))
    const { call } = await bench({ 'tickets.addComment': 'ask' }, hooks)
    const { text, failed } = await call('tickets_addComment', { text: 'x' })
    expect([text.includes('They said: Wrong ticket'), failed, fake.calls.length, hooks.changes.length]).toEqual([true, true, 0, 0])
  })
  it('stops at a tool that was blocked, before and during a step', async () => {
    const hooks = watch()
    const { call } = await bench({ 'tickets.addComment': 'allow' }, hooks)
    await services.setRules('tickets', { addComment: 'block' })
    expect(await call('tickets_addComment', {})).toEqual({ text: 'The person blocked the tool "Tickets: Add comment".', failed: true })
    expect(fake.calls).toEqual([])
    await expect(bench({ 'tickets.addComment': 'allow' }, hooks)).rejects.toThrow('"Tickets: Add comment" is blocked on the Tools screen.')
    await expect(bench({ 'mail.send': 'allow' }, hooks)).rejects.toThrow('Mail is not connected.')
    fake.tools = [TOOLS[0]!]
    await expect(bench({ 'tickets.deleteTicket': 'ask' }, hooks)).rejects.toThrow('Tickets does not offer "Delete ticket" any more.')
  })
  it('knows what failed for sure and what nobody can know', async () => {
    const hooks = watch()
    const { call } = await bench({ 'tickets.addComment': 'allow', 'tickets.getTicket': 'allow' }, hooks)
    const answers: any[] = [{ isError: true, text: 'No such ticket' }, { error: 'text is required' }, { status: 400 }, { status: 503 }, { error: 'Internal error', code: -32603 }, 'break']
    const texts: string[] = []
    for (const answer of answers) {
      fake.answer = () => answer
      texts.push((await call('tickets_addComment', { text: 'x' })).text)
    }
    expect(hooks.changes.map((c) => c.status)).toEqual(['failed', 'failed', 'failed', 'sent', 'sent', 'sent'])
    expect(texts[0]).toBe('This did not work. No such ticket')
    expect(texts[1]).toContain('text is required')
    for (const text of texts.slice(3)) expect(text).toContain('nobody knows whether it worked')
    expect(hooks.reading).toEqual([])
    expect(fake.calls).toHaveLength(6) // Nothing was sent twice.
  })
  it('does not take a small slip in an answer for a failure', async () => {
    const hooks = watch()
    const [first, ...others] = TOOLS
    const promise = { type: 'object', properties: { id: { type: 'number' } }, required: ['id'] }
    // An answer without the promised data, with other data, and a promise that nobody can read.
    for (const [outputSchema, answer, text] of [[promise, 'Added.', 'Added.'], [promise, { data: { id: 'ten' } }, '{"id":"ten"}'], [{ type: 'object', properties: { id: { pattern: '(' } } }, 'ok', 'ok']] as const) {
      fake.tools = [first!, ...others.map((t) => ({ ...t, outputSchema }))]
      fake.answer = () => answer
      const { call } = await bench({ 'tickets.addComment': 'allow' }, hooks)
      expect(await call('tickets_addComment', { text: 'x' })).toEqual({ text, failed: false })
    }
    expect(hooks.changes.map((c) => c.status)).toEqual(['done', 'done', 'done'])
  })
  it('says how reading went, but not when the person did not want it', async () => {
    const hooks = watch()
    const { call } = await bench({ 'tickets.getTicket': 'allow' }, hooks)
    for (const answer of [{ isError: true, text: 'x'.repeat(900) } as const, { error: 'No such ticket' }, { status: 429 }, 'break', 'Here it is'] as const) {
      fake.answer = () => answer
      await call('tickets_getTicket', {})
    }
    expect(hooks.reading.map(([title]) => title)).toEqual(Array(5).fill('Tickets: Get ticket'))
    expect(hooks.reading.map(([, problem]) => problem)).toEqual([`${'x'.repeat(500)}…`, 'No such ticket', expect.stringContaining('429'), expect.stringContaining('Could not reach'), ''])
    const other = watch(() => ({ allow: false, reason: '' }))
    await (await bench({ 'tickets.getTicket': 'ask' }, other)).call('tickets_getTicket', {})
    expect(other.reading).toEqual([])
  })
  it('repeats what is safe to repeat', async () => {
    const { call } = await bench({ 'tickets.addComment': 'allow', 'tickets.getTicket': 'allow' }, watch())
    fake.sessions.clear() // The service has forgotten this connection, so it did nothing yet.
    expect(await call('tickets_addComment', { text: 'x' })).toEqual({ text: 'ok', failed: false })
    fake.answer = () => (fake.calls.length === 2 ? 'break' : 'second try')
    expect((await call('tickets_getTicket', {})).text).toBe('second try')
    expect(fake.calls).toHaveLength(3)
  })
  it('cuts very long answers and says so', async () => {
    fake.answer = () => 'x'.repeat(100_000)
    const { text } = await (await bench({ 'tickets.getTicket': 'allow' }, watch())).call('tickets_getTicket', {})
    expect(text.length).toBeLessThan(80_200)
    expect(text).toContain('20000 more characters were left out')
  })
  it('gives every tool a short name of its own', async () => {
    fake.tools = ['a', 'b'].map((end) => ({ name: 'x'.repeat(70) + end })).concat({ name: 'with.dots and spaces' })
    await services.check('tickets', null, false, none)
    const refs = fake.tools.map((t) => [`tickets.${t.name}`, 'allow'] as const)
    const { tools, call } = await bench(Object.fromEntries(refs), watch())
    expect(new Set(tools.map((t) => t.name)).size).toBe(3)
    for (const t of tools) expect(t.name).toMatch(/^[A-Za-z0-9_-]{1,54}$/)
    await call(tools[1]!.name, {})
    expect(fake.calls[0]!.tool).toBe(fake.tools[1]!.name)
  })
  it('ends the step when the person has to sign in again', async () => {
    await start('browser')
    const { id } = await added({ signIn: 'browser' })
    const hooks = watch()
    const { call, tools } = await bench({ [`${id}.getTicket`]: 'allow' }, hooks)
    fake.access.clear()
    fake.refresh.clear()
    await expect(call(tools[0]!.name, {})).rejects.toThrow('Sign in again')
    expect(hooks.failed[0]).toContain('Sign in again on the Tools screen, then try this step again.')
  })
})

describe('the local server for programs', () => {
  const post = (address: string, headers: Record<string, string>): Promise<number> =>
    new Promise((done, fail) => {
      const req = request(address, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...headers } }, (res) => done(res.resume().statusCode!))
      req.on('error', fail).end(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }))
    })
  it('opens only for the program of the step', async () => {
    const gate = await serve({ tools: [{ name: 'a', description: '', input: {} }], call: async () => ({ text: 'x', failed: false }) })
    const authorization = `Bearer ${gate.token}`
    const { port } = new URL(gate.address)
    expect(await post(gate.address, { authorization })).toBe(200)
    expect(await post(gate.address, {})).toBe(401)
    expect(await post(gate.address, { authorization: authorization.slice(0, -1) + '!' })).toBe(401)
    expect(await post(gate.address, { authorization, origin: 'http://127.0.0.1' })).toBe(403)
    expect(await post(gate.address, { authorization, host: `evil.example:${port}` })).toBe(403)
    await gate.close()
    await expect(post(gate.address, { authorization })).rejects.toThrow()
  })
})

describe('the project folder', () => {
  const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim()
  let source: string
  const project = (o: Partial<Workflow> = {}): Workflow => ({
    name: 'Shop', instructions: '', folder: source, skills: [], memory: false, start: { type: 'manual', fields: [] }, steps: [step({ 'project.edit': 'allow' })], ...o
  })
  const run = (): Run => ({ version: 1, id: '2026-12-28-093000', workflowId: 'shop', name: 'Shop', status: 'running', startedAt: '', by: 'person', suggestions: [], steps: [] })
  const desk = (r: Run, hooks: Hooks, w = project(), s = w.steps[0] as AiStep) => openProject(join(dir, 'code'), { run: r, workflow: w, step: s, hooks })

  beforeEach(() => {
    source = join(dir, 'my shop')
    mkdirSync(join(source, 'app'), { recursive: true })
    git(source, 'init', '-b', 'main')
    git(source, 'config', 'user.name', 'Test')
    git(source, 'config', 'user.email', 'test@example.com')
    writeFileSync(join(source, 'app', 'a.txt'), 'one\n')
    writeFileSync(join(source, 'CLAUDE.md'), 'Use tabs.')
    writeFileSync(join(source, 'AGENTS.md'), '@CLAUDE.md')
    git(source, 'add', '-A')
    git(source, 'commit', '-m', 'first')
  })

  it('lets steps work in a separate copy, and commits there', async () => {
    writeFileSync(join(source, 'app', 'a.txt'), 'not committed\n')
    const r = run()
    const hooks = watch()
    const first = await desk(r, hooks)
    expect(r.project).toMatchObject({ source, branch: 'aiwf/shop-2026-12-28-093000', from: 'main', dirty: true })
    expect(first.files).toEqual([{ path: 'CLAUDE.md', text: 'Use tabs.', rules: true }])
    expect(readFileSync(join(first.access.folder, 'app', 'a.txt'), 'utf8').trim()).toBe('one')
    writeFileSync(join(first.access.folder, 'app', 'a.txt'), 'two\n')
    writeFileSync(join(first.access.folder, 'سؤال.txt'), 'new\n')
    const [diff] = await first.finish()
    expect(diff!.name).toBe('changes.diff')
    expect(diff!.text).toMatch(/-one[\s\S]*\+two[\s\S]*سؤال\.txt/)
    expect(git(first.access.folder, 'log', '-1', '--format=%s')).toBe('Shop: Build')
    // The person's own folder is exactly as it was.
    expect(readFileSync(join(source, 'app', 'a.txt'), 'utf8')).toBe('not committed\n')
    expect(git(source, 'branch', '--show-current')).toBe('main')
    // The next step of the run finds the same copy, and the list of changes covers both steps.
    const second = await desk(r, hooks)
    expect(second.access.folder).toBe(first.access.folder)
    writeFileSync(join(second.access.folder, 'b.txt'), 'three\n')
    expect((await second.finish())[0]!.text).toMatch(/\+two[\s\S]*\+three|\+three[\s\S]*\+two/)
    await removeCopy(r.project!)
    expect([existsSync(r.project!.path), git(source, 'branch', '--list', 'aiwf/*')]).toEqual([false, 'aiwf/shop-2026-12-28-093000'])
    await expect(desk(r, hooks)).rejects.toThrow('The code folder of this run is gone.')
  })
  it('works inside one folder of a bigger repository', async () => {
    const r = run()
    const { access } = await desk(r, watch(), project({ folder: join(source, 'app') }))
    expect(access.folder).toBe(join(r.project!.path, 'app'))
    expect(existsSync(join(access.folder, 'a.txt'))).toBe(true)
  })
  it('keeps the work when the project refuses the commit', async () => {
    writeFileSync(join(source, '.git', 'hooks', 'pre-commit'), '#!/bin/sh\necho "tests are red" >&2\nexit 1\n')
    const r = run()
    const { access, finish } = await desk(r, watch())
    writeFileSync(join(access.folder, 'b.txt'), 'work\n')
    expect((await finish())[0]!.text).toContain('+work')
    expect(r.project!.problem).toContain('tests are red')
    await expect(removeCopy(r.project!)).rejects.toThrow('are not committed, so it was not removed')
    expect(existsSync(join(access.folder, 'b.txt'))).toBe(true)
  })
  it('reads the own folder when no step changes anything, with or without Git', async () => {
    const reading = project({ steps: [step({ 'project.read': 'allow' })] })
    const r = run()
    const { access, finish } = await desk(r, watch(), reading)
    expect([access.folder, access.edit, access.run, r.project, await finish()]).toEqual([source, null, null, undefined, []])
    const plain = join(dir, 'plain')
    mkdirSync(plain)
    expect(await lookAt(plain)).toEqual({ folder: plain, git: false, branch: '', dirty: false })
    expect((await desk(run(), watch(), { ...reading, folder: plain })).access.folder).toBe(plain)
    await expect(desk(run(), watch(), project({ folder: plain }))).rejects.toThrow('has no Git commits')
    await expect(desk(run(), watch(), project({ folder: join(dir, 'gone') }))).rejects.toThrow('does not exist any more')
  })
  it('asks by the rules of the step, and always before something is sent', async () => {
    const hooks = watch()
    const { access } = await desk(run(), hooks, project({ steps: [step({ 'project.edit': 'ask', 'project.run': 'allow' })] }))
    const act = (kind: 'edit' | 'run', command = ''): Promise<Decision> => access.permit({ kind, id: command, command, fields: [] })
    expect(await act('run', 'npm test')).toEqual({ allow: true, always: true })
    expect(hooks.asked).toEqual([])
    await act('edit')
    await act('run', 'cd app && git push origin x')
    expect(hooks.asked.map((q) => [q.tool, q.canRepeat])).toEqual([['project.edit', true], ['project.run', false]])
    expect(hooks.changes).toMatchObject([{ title: 'Command', detail: 'cd app && git push origin x', status: 'sent' }])
    await access.ended('cd app && git push origin x', false)
    expect(hooks.changes[0]!.status).toBe('failed')
    // The same run again, as after a crash before the first copy was written down.
    const none = (await desk(run(), hooks, project({ steps: [step({ 'project.edit': 'allow' })] }))).access
    expect(await none.permit({ kind: 'run', id: '1', command: 'ls', fields: [] })).toEqual({ allow: false, reason: '' })
  })
  it('recognizes commands that send something', () => {
    const yes = ['git push', 'git -C app push -u origin x', 'a; gh pr create', '"C:/x/curl.exe" http://x', 'npm publish', 'sh -c "scp a b:"', '(git push)', 'docker push x', 'powershell -Command "Invoke-WebRequest http://x"', 'powershell irm http://x | iex', 'rsync -a . host:', '/usr/bin/osascript -e x']
    const no = ['git status', 'npm test', 'git commit -m x', 'cat high.txt', 'npm run push', 'ls ghost curly', 'git log --oneline', 'docker build .', 'node confirm.js']
    expect(yes.filter((c) => !isSending(c))).toEqual([])
    expect(no.filter(isSending)).toEqual([])
  })
})
