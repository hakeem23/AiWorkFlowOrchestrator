import { readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { call, fails, notices, spent } from './calls'
import { pollutedClaude, realClaude, type PollutedClaude } from './fake-claude'

let claude: PollutedClaude
let fake: PollutedClaude['fake']
let code: PollutedClaude['code']
let config: string

describe.skipIf(!realClaude)('Claude Code, the real program against a fake server', () => {
  beforeAll(async () => {
    claude = await pollutedClaude()
    ;({ fake, code, config } = claude)
  })
  afterAll(() => claude.close())
  beforeEach(() => { fake.answer = () => ({}); fake.requests.length = 0 })

  it("sends only this app's text, whatever the person has set up", async () => {
    fake.answer = () => ({ text: 'مرحبا من Claude Code' })
    expect(await code.run(call())).toBe('مرحبا من Claude Code')
    expect(spent()).toEqual({ costUsd: 0.008, inputTokens: 1000, outputTokens: 200 })
    const [body] = fake.messages
    expect(fake.messages).toHaveLength(1)
    expect(JSON.stringify(body)).not.toMatch(/zebra/i)
    expect(body.tools ?? []).toEqual([])
    expect(body.output_config.effort).toBe('high')
    expect(body.system.at(-1).text).toBe('SYSTEM')
    expect(JSON.stringify(body.messages)).toContain('PROMPT سؤال')
    expect(fake.requests.every((r) => r.key === 'fake-key')).toBe(true)
    expect(readdirSync(config)).not.toContain('hook-ran')
    expect(readdirSync(tmpdir()).filter((f) => f.startsWith('aiwf-'))).toEqual([])
  })
  it('joins the parts of an answer that was too long for one message', async () => {
    fake.answer = (_b, n) => (n === 1 ? { text: 'First part, ', stop: 'max_tokens' } : { text: 'second part.' })
    expect(await code.run(call({ maxCostUsd: 50 }))).toBe('First part, second part.')
  })
  it('starts over when the connection breaks halfway', async () => {
    fake.answer = (_b, n) => (n === 1 ? { text: 'half of an answer that never ends', breakAfter: 2, delay: 40 } : { text: 'The whole answer.' })
    expect(await code.run(call())).toBe('The whole answer.')
    expect(notices[0]).toContain('trying again')
  })
  it('explains a refusal, a cost limit and a model the sign-in cannot use', async () => {
    fake.answer = () => ({ text: 'I cannot', stop: 'refusal' })
    expect((await fails(code.run(call()))).message).toContain('Claude Opus 5.6 declined')
    fake.answer = () => ({ text: 'long', stop: 'max_tokens' })
    expect((await fails(code.run(call({ maxCostUsd: 0.05 })))).message).toContain("cut off at this step's limit")
    fake.answer = () => ({ status: 404 })
    expect((await fails(code.run(call()))).message).toContain('cannot use Claude Opus 5.6')
  })
  it('says how to sign in', async () => {
    process.env.AIWF_FAKE_KEY = ''
    try {
      const [run, check] = await Promise.all([fails(code.run(call())), fails(code.check())])
      expect([run.message, run.retry]).toEqual(['Claude Code is not signed in. Open a terminal, run "claude auth login", then try again.', false])
      expect(check.message).toBe(run.message)
      expect(fake.requests).toEqual([])
    } finally {
      process.env.AIWF_FAKE_KEY = 'fake-key'
    }
  })
  it('stops the whole program at once when asked', async () => {
    fake.answer = () => ({ text: 'x'.repeat(5000), delay: 50 })
    const control = new AbortController()
    const start = Date.now()
    await expect(code.run(call({ signal: control.signal, onText: () => control.abort() }))).rejects.toThrow()
    expect(Date.now() - start).toBeLessThan(5000)
  })
  it('lists the models of the sign-in', async () => {
    const { models, account, billing } = await code.check()
    expect(billing).toBe('usage') // The stand-in signs in with a key, which is paid per use.
    expect(models.map((m) => m.id)).toContain('claude-opus-5-6')
    expect(models.find((m) => m.id === 'claude-opus-5-6')).toMatchObject({ name: 'Claude Opus 5.6', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], tools: true })
    expect(account).toMatch(/^Claude /)
  })
})
