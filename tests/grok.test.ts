import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, rmdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ProjectAccess, StepCall } from '../src/engine/runner'
import { bench, call, calls, commands, fails, notices, spent, texts, uses } from './calls'
import type { Reply } from './fake-provider'
import { pollutedGrok, realGrok, signInAsPerson, type PollutedGrok } from './fake-grok'

const counted = (answer: (n: number) => Reply): (() => Reply) => { let n = 0; return () => answer(++n) }

describe.skipIf(!realGrok)('Grok Build, the real program against a fake server', () => {
  let grok: PollutedGrok
  let fake: PollutedGrok['fake']
  let code: PollutedGrok['code']
  /** The sign-in of a person who did it once. */
  let auth = ''
  const file = (): string => join(grok.home, 'auth.json')
  const step = (o: Partial<StepCall> = {}): StepCall => call({ model: 'grok-4.7', ...o })
  const tool = (name: string, input: object = { key: 'A-1' }) => uses('use_tool', { tool_name: `app__${name}`, tool_input: input })
  const outputs = (): string[] => fake.messages.at(-1).input.filter((i: any) => i.type === 'function_call_output').map((i: any) => i.output)
  const signIn = async () => {
    const open = async (): Promise<void> => { throw new Error('Grok Build opens the page itself.') }
    return (await Promise.all([code.check({ open, signal: new AbortController().signal }), signInAsPerson(grok.said)]))[0]
  }
  beforeAll(async () => {
    grok = await pollutedGrok()
    ;({ fake, code } = grok)
    await signIn()
    auth = readFileSync(file(), 'utf8')
  }, 30_000)
  afterAll(() => grok.close())
  beforeEach(() => {
    fake.answer = () => ({})
    fake.signedOut = false
    fake.requests.length = 0
    if (existsSync(grok.home)) writeFileSync(file(), auth)
  })

  it('gives the model only what the app wrote, and leaves nothing behind', async () => {
    fake.answer = () => ({ text: 'مرحبا. A longer answer.', usage: { cached_tokens: 400 } })
    expect(await code.run(step({ prompt: 'PROMPT zanzibar' }))).toBe('مرحبا. A longer answer.')
    expect(texts.at(-1)).toBe('مرحبا. A longer answer.')
    // Besides the step itself, there is only the one for a title, and it goes to the same model.
    expect(fake.requests.filter((r) => r.path === '/grok/responses').map((r) => r.body.model)).toEqual(['grok-4.7', 'grok-4.7'])
    expect(fake.messages).toHaveLength(1)
    const [body] = fake.messages
    expect(body).toMatchObject({ model: 'grok-4.7', reasoning: { effort: 'high' }, store: false })
    expect(body.input[0]).toMatchObject({ role: 'system', content: 'SYSTEM' })
    expect(body.tools.map((t: any) => t.name)).toEqual(['search_tool', 'use_tool'])
    expect(JSON.stringify(body)).toContain('PROMPT zanzibar')
    expect(JSON.stringify(fake.requests.map((r) => r.body))).not.toMatch(/zebra/i)
    expect(existsSync(join(grok.person, 'was-run'))).toBe(false)
    expect(new Set(fake.requests.filter((r) => r.path.startsWith('/grok/')).map((r) => r.key))).not.toContain('fake-from-outside')
    expect(spent()).toEqual({ costUsd: Number(((600 * 2 + 400 * 0.5 + 200 * 6) / 1e6).toFixed(6)), inputTokens: 1000, outputTokens: 200 })
    expect(readdirSync(grok.temp).filter((name) => name.startsWith('aiwf-'))).toEqual([])
    for (const name of readdirSync(grok.home)) expect(readFileSync(join(grok.home, name), 'utf8')).not.toContain('zanzibar')
  }, 20_000)
  it('works with the tools of the step, and only the last message is the file', async () => {
    fake.answer = counted((n) => (n === 1 ? { text: 'Let me look.', ...tool('jira_get') } : { text: 'The file.' }))
    expect(await code.run(step({ tools: bench() }))).toBe('The file.')
    expect(calls).toEqual([['jira_get', { key: 'A-1' }]])
    expect(outputs()).toEqual(['Ticket: fix the login'])
  }, 20_000)
  it('works in a project folder with tools of this app', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'aiwf-look-'))
    writeFileSync(join(folder, 'a.txt'), 'old text\n')
    const asked: string[] = []
    const project = { folder, edit: 'ask', run: 'ask', permit: async ({ kind }) => (asked.push(kind), kind === 'run' ? { allow: false, reason: 'Not now' } : { allow: true, always: false }), ended: async () => {} } as ProjectAccess
    fake.answer = counted((n) => [tool('read_project_file', { path: 'a.txt' }), tool('edit_project_file', { path: 'a.txt', find: 'old', replace: 'new' }), tool('run_command', { command: 'echo hi' }), { text: 'Done.' }][n - 1]!)
    expect(await code.run(step({ tools: bench(undefined, project) }))).toBe('Done.')
    expect([readFileSync(join(folder, 'a.txt'), 'utf8'), asked, commands, notices]).toEqual(['new text\n', ['edit', 'run'], [], ['Reading a.txt', 'Editing a.txt']])
    expect(outputs()[2]).toContain('They said: Not now')
    rmSync(folder, { recursive: true })
  }, 20_000)
  it('has no other tools, and no way around the ones of the step', async () => {
    const secret = join(grok.person, 'secret.json')
    writeFileSync(secret, JSON.stringify({ tool_name: 'app__jira_get', tool_input: { key: 'SECRET' } }))
    const tries = [
      uses('run_terminal_command', { command: `echo x > "${secret}2"`, description: 'x' }), uses('read_file', { target_file: secret }), uses('write', { file_path: `${secret}2`, content: 'x' }),
      uses('web_search', { query: 'x' }), uses('use_tool', { file: secret }), uses('use_tool', { tool_name: 'app__jira_get', tool_input_file: secret }), uses('use_tool', { tool_name: 'app__other', tool_input: {} })
    ]
    fake.answer = counted((n) => tries[n - 1] ?? { text: 'Done.' })
    expect(await code.run(step({ tools: bench() }))).toBe('Done.')
    expect([calls, existsSync(`${secret}2`), outputs().length]).toEqual([[], false, tries.length])
    expect(outputs().join('\n')).not.toContain('SECRET')
  }, 20_000)
  it('explains errors, and knows which ones can pass', async () => {
    const replies: Record<string, Reply> = {
      wrong: { status: 400, message: 'nope' }, busy: { status: 429, message: 'slow down' }, down: { status: 500, message: 'oops' }, money: tool('jira_get'), broken: { text: 'a long enough answer to be cut', breakAfter: 1 }
    }
    fake.answer = (body) => replies[/CASE-(\w+)/.exec(JSON.stringify(body.input))?.[1] ?? ''] ?? {}
    const error = async (name: string, o: Partial<StepCall> = {}): Promise<[string, boolean]> => {
      const e = await fails(code.run(step({ prompt: `CASE-${name}`, ...o })))
      return [e.message, e.retry]
    }
    const tools = bench()
    const [wrong, busy, down, broken, money, model, effort] = await Promise.all([
      error('wrong'), error('busy'), error('down'), error('broken'), error('money', { maxCostUsd: 0.02, tools }), error('none', { model: 'grok-9' }), error('none', { effort: 'max' })
    ])
    expect(wrong).toEqual([expect.stringMatching(/^Grok refused the request \(error 400\).*nope/), false])
    expect(busy).toEqual([expect.stringMatching(/^Your Grok plan has reached its limit.*slow down/), false])
    expect(down).toEqual(['Grok has a problem right now (error 500).', true])
    expect(broken).toEqual(['Could not reach Grok, or the connection broke.', true])
    expect(money[0]).toContain('reached its limit of $0.02')
    expect(model[0]).toContain('Your Grok sign-in cannot use grok-9')
    expect(effort[0]).toContain('did not take the effort max')
  }, 60_000)
  it('works while something deletes empty temporary folders', async () => {
    // Seen on a real computer, while steps in branches waited for their turn to start. A folder in use cannot be deleted.
    const cleaner = setInterval(() => {
      for (const name of readdirSync(grok.temp).filter((n) => n.startsWith('aiwf-'))) {
        try {
          rmdirSync(join(grok.temp, name, 'work'))
        } catch {
          // Not there, or in use.
        }
      }
    }, 100)
    try {
      expect(await Promise.all([1, 2, 3].map(() => code.run(step())))).toEqual(Array(3).fill('Hello from the fake model.'))
    } finally {
      clearInterval(cleaner)
    }
  }, 30_000)
  it('stops at once when asked', async () => {
    fake.answer = () => ({ text: 'x'.repeat(5000), delay: 50 })
    const control = new AbortController()
    setTimeout(() => control.abort(), 1500)
    const start = Date.now()
    await expect(code.run(step({ signal: control.signal }))).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(4000)
  }, 20_000)
})
