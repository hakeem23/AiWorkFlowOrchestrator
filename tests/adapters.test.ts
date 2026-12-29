import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { ModelAdapter } from '../src/adapters/index'
import { openaiAdapter } from '../src/adapters/openai'
import { costUsd, guessTokens, maxOutput, priceOf } from '../src/adapters/prices'
import { StepError, type ProjectAccess, type StepCall } from '../src/engine/runner'
import type { Provider } from '../src/shared/connection'
import { bench, call, calls, commands, direct, fails, notices, spent, texts, used, uses } from './calls'
import { WRONG_GROK_KEY, fakeProvider, type FakeProvider } from './fake-provider'

let fake: FakeProvider
beforeAll(async () => { fake = await fakeProvider() })
afterAll(() => fake.close())
beforeEach(() => { fake.answer = () => ({}); fake.requests.length = 0 })
const on = (provider: Exclude<Provider, 'openai' | 'grok'>, key?: string): ModelAdapter => direct(provider, fake.url, key)

describe('direct connections', () => {
  it('sends the prompt and puts the streamed answer together', async () => {
    fake.answer = () => ({ text: 'مرحبا بالعالم. A longer answer in pieces.' })
    const answer = await on('claude').run(call())
    expect(answer).toBe('مرحبا بالعالم. A longer answer in pieces.')
    expect(used).toEqual([{ costUsd: 0.008, inputTokens: 1000, outputTokens: 200 }])
    expect(texts.length).toBeGreaterThan(2)
    expect(texts.at(-1)).toBe(answer)
    expect(fake.messages[0]).toMatchObject({
      model: 'claude-opus-5-6', system: 'SYSTEM', messages: [{ role: 'user', content: 'PROMPT سؤال' }],
      thinking: { type: 'adaptive' }, output_config: { effort: 'high' }, stream: true
    })
    expect(fake.requests[0]!.key).toBe('fake-key')
  })
  it('asks each provider for effort in its own way', async () => {
    const sent = async (p: 'deepseek' | 'local', effort: string | null): Promise<object> => {
      fake.requests.length = 0
      await on(p).run(call({ effort, model: 'm' }))
      const { thinking, output_config } = fake.messages[0]
      return { thinking, output_config }
    }
    const enabled = { type: 'enabled', budget_tokens: 1024 }
    expect(await sent('deepseek', 'max')).toEqual({ thinking: enabled, output_config: { effort: 'max' } })
    expect(await sent('deepseek', 'off')).toEqual({ thinking: { type: 'disabled' }, output_config: undefined })
    expect(await sent('local', 'on')).toEqual({ thinking: enabled, output_config: undefined })
    expect(await sent('local', null)).toEqual({ thinking: undefined, output_config: undefined })
    expect(fake.requests.at(-1)!.path).toBe('/v1/messages')
  })
  it('lists models with their own effort levels', async () => {
    expect((await on('claude').check()).models).toEqual([
      { id: 'claude-opus-5-6', name: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], maxOutput: 128000, adaptive: true, tools: true },
      { id: 'claude-haiku-4-5', name: 'Claude Haiku 4.5', efforts: [], maxOutput: 64000, adaptive: false, tools: true }
    ])
    expect((await on('deepseek').check()).models[0]).toEqual({
      id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash', efforts: ['off', 'low', 'high', 'max'], defaultEffort: 'high', maxOutput: 393216, tools: true
    })
    const local = await on('local', '').check()
    expect(local.models.map((m) => [m.id, m.efforts.join(), m.defaultEffort, m.tools])).toEqual([
      ['gpt-oss:20b', 'low,medium,high', 'medium', true], ['qwen3', 'off,on', 'on', true], ['llama3', '', undefined, false]
    ])
  })
  it('explains errors, and knows which ones can pass', async () => {
    const error = async (reply: object, p: 'claude' | 'deepseek' = 'claude'): Promise<[string, boolean]> => {
      fake.answer = () => reply
      const e = await fails(on(p).run(call({ maxCostUsd: 50 })))
      return [e.message, e.retry]
    }
    expect(await error({ status: 401 })).toEqual(['Claude API did not accept the API key. Check it on the Models screen.', false])
    expect(await error({ status: 404, message: 'nope' })).toEqual(['Claude API has no model called claude-opus-5-6. It said: nope', false])
    expect(await error({ status: 402, message: 'Insufficient Balance' }, 'deepseek')).toEqual(['DeepSeek refused the request (error 402). It said: Insufficient Balance', false])
    expect(await error({ status: 400, message: 'bad fake-key here' })).toEqual(['Claude API refused the request (error 400). It said: bad *** here', false])
    expect((await error({ stop: 'refusal' }))[0]).toContain('Claude Opus 5.6 declined')
    expect((await error({ stop: 'max_tokens' }))[0]).toContain('longer than this model can write')
    expect((await error({ stop: 'model_context_window_exceeded' }))[0]).toBe('The files are too long for this model.')
    expect(await error({ text: 'a long enough answer to be cut', breakAfter: 1 })).toEqual(['Could not reach Claude API, or the connection broke.', true])
  })
  it('says a busy service can be tried again', async () => {
    fake.answer = () => ({ status: 529 })
    const [busy, limited, off, bad] = await Promise.all([
      fails(on('claude').run(call())),
      (async () => { const f = await fakeProvider(() => ({ status: 429, message: 'slow down' })); try { return await fails(direct('claude', f.url).run(call())) } finally { await f.close() } })(),
      fails(direct('local', 'http://127.0.0.1:9', '').check()),
      fails(on('deepseek', 'fake-bad').check())
    ])
    expect([busy.message, busy.retry]).toEqual(['Claude API has a problem right now (error 529).', true])
    expect([limited.message, limited.retry]).toEqual(['Claude API is limiting how much you can send right now. It said: slow down', true])
    expect(off.message).toBe('Could not reach Ollama, or the connection broke. Is Ollama running?')
    expect(bad.message).toBe('DeepSeek did not accept the API key. Check it on the Models screen.')
  })
  it('stops at once when asked', async () => {
    fake.answer = () => ({ text: 'x'.repeat(5000), delay: 50 })
    const control = new AbortController()
    setTimeout(() => control.abort(), 200)
    const start = Date.now()
    await expect(on('claude').run(call({ signal: control.signal }))).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(1500)
  })
})

describe('tools on direct connections', () => {
  const final = { text: 'The file.' }

  it('goes back and forth until the model is done, and only keeps its last message', async () => {
    fake.answer = (_b, n) => (n === 1 ? { text: 'Let me look.', thinks: true, ...uses('jira_get') } : { ...final, usage: { input_tokens: 100, cache_read_input_tokens: 1000 } })
    expect(await on('claude').run(call({ tools: bench() }))).toBe('The file.')
    expect(calls).toEqual([['jira_get', { key: 'A-1' }]])
    const [first, second] = fake.messages
    expect(first.tools).toEqual([{ name: 'jira_get', description: 'Reads a ticket', input_schema: { type: 'object', properties: { key: { type: 'string' } } } }])
    expect(first.cache_control).toEqual({ type: 'ephemeral' })
    expect(second.messages).toEqual([
      ...first.messages,
      {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: '', signature: 'note-1' }, { type: 'text', text: 'Let me look.' },
          { type: 'tool_use', id: 'toolu_1_0', name: 'jira_get', input: { key: 'A-1' } }
        ]
      },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1_0', content: 'Ticket: fix the login' }] }
    ])
    // The first request costs $0.008. The second one reads 1000 known tokens for a twentieth of the price.
    expect(spent()).toEqual({ costUsd: 0.008 + 0.0046, inputTokens: 2100, outputTokens: 400 })
  })
  it('tells the model when a tool did not work', async () => {
    fake.answer = (_b, n) => (n === 1 ? { tools: [...uses('jira_get').tools, ...uses('jira_get', { key: 'A-2' }).tools] } : final)
    await on('deepseek').run(call({ model: 'deepseek-v4-pro', tools: bench((_n, { key }) => ({ text: `${key}!`, failed: key === 'A-2' })) }))
    expect(fake.messages[1].messages.at(-1).content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_1_0', content: 'A-1!' }, { type: 'tool_result', tool_use_id: 'toolu_1_1', content: 'A-2!', is_error: true }
    ])
    expect(fake.messages[0].cache_control).toBeUndefined()
  })
  it('stops when the next round could cost more than the limit', async () => {
    fake.answer = () => ({ ...uses('jira_get'), usage: { input_tokens: 10_000, output_tokens: 1000 } })
    const error = await fails(on('claude').run(call({ maxCostUsd: 0.2, tools: bench() })))
    expect(error.message).toBe('This step reached its limit of $0.2 before it was done. Raise the limit, or give it less to do.')
    expect(spent().costUsd).toBeLessThan(0.2)
    expect(calls.length).toBeGreaterThan(1)
  })
  it('repeats only the request when the connection breaks, not the tools', async () => {
    fake.answer = (_b, n) => (n === 1 ? uses('jira_get') : n === 2 ? { text: 'Half of the file', breakAfter: 1, delay: 30 } : final)
    let tries = 0
    const request: StepCall['request'] = async (work) => {
      for (;;) try { return await work() } catch (e) { if (!(e as StepError).retry || ++tries > 3) throw e }
    }
    expect(await on('claude').run(call({ tools: bench(), request }))).toBe('The file.')
    expect([tries, calls.length, fake.messages.length]).toEqual([1, 1, 3])
  })
})

describe('OpenAI', () => {
  const sol = { id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'high'], maxOutput: 128000 }
  const openai = (key = 'fake-key'): ModelAdapter =>
    openaiAdapter({ id: 'o', name: 'OpenAI', provider: 'openai', signIn: 'key', models: [sol] }, key, `${fake.url}/openai`)
  const ask = (o: Partial<StepCall> = {}): Promise<string> => openai().run(call({ model: 'gpt-6.2-sol', ...o }))

  it('sends the prompt and keeps nothing at OpenAI', async () => {
    fake.answer = () => ({ text: 'مرحبا بالعالم. A longer answer.', usage: { cached_tokens: 500 } })
    expect(await ask()).toBe('مرحبا بالعالم. A longer answer.')
    expect(texts.at(-1)).toBe('مرحبا بالعالم. A longer answer.')
    expect(fake.requests[0]).toMatchObject({
      path: '/openai/responses', key: 'fake-key',
      body: { model: 'gpt-6.2-sol', instructions: 'SYSTEM', input: [{ role: 'user', content: 'PROMPT سؤال' }], reasoning: { effort: 'high' }, store: false, stream: true }
    })
    expect(fake.messages[0].tools).toBeUndefined()
    expect(used).toEqual([{ costUsd: (500 * 2 + 500 * 0.1 + 200 * 10) / 1e6, inputTokens: 1000, outputTokens: 200 }])
  })
  it('uses tools, and gives the model its own notes back', async () => {
    fake.answer = (_b, n) => (n === 1 ? { text: 'Let me look.', thinks: true, ...uses('jira_get') } : { text: 'The file.' })
    expect(await ask({ tools: bench() })).toBe('The file.')
    const [first, second] = fake.messages
    expect(first.tools).toEqual([{ type: 'function', name: 'jira_get', description: 'Reads a ticket', parameters: { type: 'object', properties: { key: { type: 'string' } } }, strict: false }])
    expect(second.input.map((i: any) => i.type ?? i.role)).toEqual(['user', 'reasoning', 'message', 'function_call', 'function_call_output'])
    expect(second.input[1].encrypted_content).toBe('note-1')
    expect(second.input[2].phase).toBe('commentary')
    expect(second.input.at(-1)).toEqual({ type: 'function_call_output', call_id: 'call_1_0', output: 'Ticket: fix the login' })
    expect(used).toHaveLength(2)
  })
  it('looks around in a project folder without any other program', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'aiwf-look-'))
    writeFileSync(join(folder, 'a.txt'), 'old text\n')
    const project = { folder, edit: null, run: null } as ProjectAccess
    fake.answer = (_b, n) => [uses('read_project_file', { path: 'a.txt' }), uses('jira_get'), { text: 'The file.' }][n - 1]!
    expect(await ask({ tools: bench(undefined, project) })).toBe('The file.')
    expect(fake.messages[0].tools.map((t: any) => t.name)).toEqual(['list_project_files', 'read_project_file', 'search_project_files', 'jira_get'])
    expect(fake.messages[2].input.filter((i: any) => i.type === 'function_call_output').map((i: any) => i.output)).toEqual(['old text\n', 'Ticket: fix the login'])
    expect([notices, calls.length]).toEqual([['Reading a.txt'], 1])
    rmSync(folder, { recursive: true })
  })
  it('explains errors, and knows which ones can pass', async () => {
    const error = async (reply: object): Promise<[string, boolean]> => {
      fake.answer = () => reply
      const e = await fails(ask({ maxCostUsd: 50 }))
      return [e.message, e.retry]
    }
    expect(await error({ status: 401, message: 'Incorrect API key: fake-key' })).toEqual(['OpenAI did not accept the API key. Check it on the Models screen.', false])
    expect(await error({ status: 404, message: 'nope' })).toEqual(['OpenAI has no model called gpt-6.2-sol. It said: nope', false])
    expect((await error({ status: 429, error: { type: 'insufficient_quota', code: 'credit_balance_exhausted' } }))).toEqual([expect.stringContaining('no credit left'), false])
    expect(await error({ stop: 'refusal' })).toEqual(['GPT-6.2 Sol declined to do this step. Change the instructions or pick another model.', false])
    expect((await error({ stop: 'content_filter' }))[0]).toContain('declined')
    expect((await error({ stop: 'max_output_tokens' }))[0]).toContain('longer than this model can write')
    expect(await error({ stop: 'failed', error: { code: 'server_error', message: 'Oops' } })).toEqual(['OpenAI has a problem right now. It said: Oops', true])
    expect(await error({ stop: 'failed', error: { code: 'invalid_prompt', message: 'Oops' } })).toEqual(['OpenAI could not finish. It said: Oops', false])
    expect(await error({ text: 'a long enough answer to be cut', breakAfter: 1 })).toEqual(['Could not reach OpenAI, or the connection broke.', true])
  })
  it('lists the models for text that the key can use', async () => {
    const { models, billing } = await openai().check()
    expect(billing).toBe('usage')
    expect(models.map((m) => [m.id, m.name, m.efforts.length])).toEqual([['gpt-7-nova', 'gpt-7-nova', 0], ['gpt-6.2-sol', 'GPT-6.2 Sol', 5], ['gpt-6-luna', 'GPT-6 Luna', 6], ['gpt-5.5', 'GPT-5.5', 5]])
    expect((await fails(openai('fake-bad').check())).message).toBe('OpenAI did not accept the API key. Check it on the Models screen.')
  })
  it('stops at once when asked', async () => {
    fake.answer = () => ({ text: 'x'.repeat(5000), delay: 50 })
    const control = new AbortController()
    setTimeout(() => control.abort(), 200)
    const start = Date.now()
    await expect(ask({ signal: control.signal })).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(1500)
  })
})

describe('Grok', () => {
  const grok = (key = 'fake-key'): ModelAdapter =>
    openaiAdapter({ id: 'g', name: 'Grok API', provider: 'grok', signIn: 'key', models: [{ id: 'grok-4.7', name: 'Grok 4.7', efforts: ['low', 'high'] }] }, key, `${fake.url}/grok`)
  const ask = (o: Partial<StepCall> = {}): Promise<string> => grok().run(call({ model: 'grok-4.7', ...o }))

  it('speaks the format of OpenAI, and trusts the cost that Grok names', async () => {
    fake.answer = () => ({ text: 'The file.', usage: { cost_in_usd_ticks: 123_000_000 } })
    expect(await ask()).toBe('The file.')
    expect(fake.requests[0]).toMatchObject({ path: '/grok/responses', key: 'fake-key', body: { model: 'grok-4.7', reasoning: { effort: 'high' }, store: false } })
    expect(used).toEqual([{ costUsd: 0.0123, inputTokens: 1000, outputTokens: 200 }])
    fake.answer = () => ({})
    await ask()
    expect(used[0]!.costUsd).toBeCloseTo((1000 * 2 + 200 * 6) / 1e6)
  })
  it('lists the models that write text, the newest first', async () => {
    const { models, account, billing } = await grok().check()
    expect([account, billing]).toEqual(['API key', 'usage'])
    expect(models.map((m) => [m.id, m.name, m.efforts, m.defaultEffort])).toEqual([
      ['grok-4.7', 'Grok 4.7', ['low', 'medium', 'high', 'xhigh'], 'high'], ['grok-4.6', 'Grok 4.6', ['low', 'medium', 'high', 'xhigh'], 'high'], ['grok-4.3', 'Grok 4.3', ['none', 'low', 'medium'], 'low']
    ])
  })
  it('knows a wrong key, although Grok calls it something else', async () => {
    const wrong = 'Grok API did not accept the API key. Check it on the Models screen.'
    expect((await fails(grok('fake-bad').check())).message).toBe(wrong)
    fake.answer = () => ({ status: 400, raw: WRONG_GROK_KEY })
    expect((await fails(ask())).message).toBe(wrong)
    fake.answer = () => ({ status: 400, raw: { code: 'x', error: 'Too long.' } })
    expect((await fails(ask())).message).toContain('Too long.')
  })
  it('works in a project folder with tools of this app', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'aiwf-grok-'))
    writeFileSync(join(folder, 'a.txt'), 'old text\n')
    const asked: string[] = []
    const project = { folder, edit: 'ask', run: 'allow', permit: async ({ kind }) => (asked.push(kind), { allow: true, always: false }), ended: async () => {} } as ProjectAccess
    fake.answer = (_b, n) => [uses('edit_project_file', { path: 'a.txt', find: 'old', replace: 'new' }), uses('run_command', { command: 'echo hi' }), { text: 'The file.' }][n - 1]!
    expect(await ask({ tools: bench(undefined, project) })).toBe('The file.')
    expect([readFileSync(join(folder, 'a.txt'), 'utf8'), asked, commands]).toEqual(['new text\n', ['edit', 'run'], ['echo hi']])
    expect(fake.messages[2].input.at(-1).output).toBe('hi')
    rmSync(folder, { recursive: true })
  })
})

describe('Qwen', () => {
  it('sets the effort without a budget', async () => {
    const sent = async (effort: string): Promise<object> => {
      fake.requests.length = 0
      await on('qwen').run(call({ effort, model: 'qwen4-max' }))
      const { thinking, output_config } = fake.messages[0]
      return { thinking, output_config }
    }
    expect(await sent('low')).toEqual({ thinking: { type: 'enabled' }, output_config: { effort: 'low' } })
    expect(await sent('on')).toEqual({ thinking: { type: 'enabled' } })
    expect(await sent('off')).toEqual({ thinking: { type: 'disabled' } })
    expect(fake.requests[0]).toMatchObject({ path: '/qwen/apps/anthropic/v1/messages', key: 'fake-key' })
    expect(used).toEqual([{ costUsd: (1000 * 1.5 + 200 * 4.5) / 1e6, inputTokens: 1000, outputTokens: 200 }])
  })
  it('lists its own models, and not those of others', async () => {
    const { models, account } = await on('qwen').check()
    expect(account).toBe('API key, Singapore')
    expect(models.map((m) => [m.id, m.name, m.efforts.length, m.defaultEffort])).toEqual([['qwen5-plus', 'qwen5-plus', 0, undefined], ['qwen4-max', 'Qwen4 Max', 4, 'high'], ['qwen3.7-plus', 'Qwen3.7 Plus', 2, 'on']])
  })
  it('explains a wrong key, and refuses one that is not meant for this', async () => {
    const wrong = 'Qwen did not accept the API key. Check it on the Models screen.'
    expect((await fails(on('qwen', 'fake-bad').check())).message).toBe(wrong)
    fake.answer = () => ({ status: 403, raw: { message: 'invalid api-key', type: 'authentication_error', param: null, code: null } })
    expect((await fails(on('qwen').run(call()))).message).toBe(wrong)
    fake.requests.length = 0
    expect((await fails(on('qwen', 'sk-sp-fake').check())).message).toContain('does not allow those for workflows')
    expect(fake.requests).toEqual([])
  })
})

describe('cost', () => {
  const night = new Date('2026-12-28T20:00:00Z'), peak = new Date('2026-12-28T07:00:00Z'), sunday = new Date('2026-12-27T07:00:00Z')
  it('uses the listed prices', () => {
    expect(costUsd('claude', 'claude-fable-5-2', { input: 1e6, output: 1e6 })).toBe(48)
    expect(costUsd('claude', 'claude-opus-5-6', { input: 0, output: 0, cached: 1e6, written: 1e6 })).toBeCloseTo(0.2 + 5)
    expect(costUsd('openai', 'gpt-5.5-2026-04-23', { input: 1e5, output: 1e5 })).toBeCloseTo(0.5 + 3)
    expect(costUsd('openai', 'gpt-5.5', { input: 3e5, output: 1e5 })).toBeCloseTo(3 + 4.5)
    expect(costUsd('claude', 'claude-haiku-4-5-20251001', { input: 1e6, output: 0 })).toBe(1)
    expect(priceOf('claude', 'claude-haiku-5-5', 200_000, night)!.output).toBe(2.5)
    expect(costUsd('deepseek', 'deepseek-v4-pro', { input: 1e6, output: 1e6 }, peak)).toBeCloseTo(5.28)
    expect(costUsd('deepseek', 'deepseek-v4-pro', { input: 1e6, output: 1e6 }, night)).toBeCloseTo(2.64)
    expect(costUsd('deepseek', 'deepseek-v4-pro', { input: 1e6, output: 1e6 }, sunday)).toBeCloseTo(2.64)
    expect(costUsd('grok', 'grok-4.7', { input: 1e5, output: 1e5, cached: 5e4 })).toBeCloseTo(0.2 + 0.6 + 0.025)
    expect(costUsd('grok', 'grok-4.7', { input: 1e5, output: 1e5, cached: 1e5 })).toBeCloseTo(2 * (0.2 + 0.6 + 0.05))
    expect(costUsd('qwen', 'qwen3.7-plus', { input: 1e5, output: 1e5, cached: 1e5 })).toBeCloseTo(0.04 + 0.16 + 0.008)
    expect(costUsd('qwen', 'qwen3.7-plus', { input: 3e5, output: 1e5 })).toBeCloseTo(0.36 + 0.48)
    expect(costUsd('qwen', 'qwen5-plus', { input: 1, output: 1 })).toBeNull()
    expect(costUsd('local', 'anything', { input: 1e6, output: 1e6 })).toBe(0)
    expect(costUsd('claude', 'claude-next-9', { input: 1, output: 1 })).toBeNull()
  })
  it('keeps the longest possible answer under the limit of the step', () => {
    const opus = { provider: 'claude' as const, model: 'claude-opus-5-6', modelMax: 128000 }
    expect(maxOutput({ ...opus, input: 1000, maxCostUsd: 0.5 })).toEqual({ tokens: 24800, byCost: true })
    expect(maxOutput({ ...opus, input: 101_000, cached: 100_000, spent: 0.476, maxCostUsd: 1 })).toEqual({ tokens: 25000, byCost: true })
    expect(maxOutput({ ...opus, input: 1, maxCostUsd: 100 })).toEqual({ tokens: 128000, byCost: false })
    expect(() => maxOutput({ ...opus, input: 1e6, maxCostUsd: 2 })).toThrow('Raise the limit')
    expect(guessTokens('abc سؤال')).toBe(6)
  })
  it('sends that limit and explains when it is reached', async () => {
    fake.answer = () => ({ stop: 'max_tokens' })
    expect((await fails(on('claude').run(call({ maxCostUsd: 0.05 })))).message).toContain("cut off at this step's limit of $0.05")
    expect(fake.messages[0].max_tokens).toBeLessThan(2500)
  })
})
