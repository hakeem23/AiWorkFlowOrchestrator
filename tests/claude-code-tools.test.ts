import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { costUsd } from '../src/adapters/prices'
import type { ProjectAccess } from '../src/engine/runner'
import { isSending } from '../src/gateway/project'
import type { Decision } from '../src/shared/run'
import { bench, call, calls, commands, direct, fails, notices, spent, uses } from './calls'
import { pollutedClaude, realClaude, type PollutedClaude } from './fake-claude'

let claude: PollutedClaude
let fake: PollutedClaude['fake']
let code: PollutedClaude['code']
let config: string

describe.skipIf(!realClaude)('tools in Claude Code, the real program against a fake server', () => {
  beforeAll(async () => {
    claude = await pollutedClaude()
    ;({ fake, code, config } = claude)
  })
  afterAll(() => claude.close())
  beforeEach(() => { fake.answer = () => ({}); fake.requests.length = 0 })

  let folder: string
  const asked: any[] = []
  const ended: [string, boolean][] = []
  /** Follows the rules like the real one, and writes down when the person would be asked. */
  const project = (o: Partial<ProjectAccess> = {}, decide: () => Decision = () => ({ allow: true, always: false })): ProjectAccess => {
    const access: ProjectAccess = {
      folder, edit: 'allow', run: 'ask',
      async permit(action) {
        if (access[action.kind] === 'allow' && !isSending(action.command ?? '')) return { allow: true, always: true }
        asked.push(action)
        return decide()
      },
      ended: async (id, worked) => void ended.push([id, worked]), ...o
    }
    return access
  }
  /** What the fake model got back from its tools. */
  const results = (): { text: string; failed: boolean }[] =>
    (fake.messages.at(-1).messages as any[]).flatMap((m) => (Array.isArray(m.content) ? m.content : [])).filter((c: any) => c.type === 'tool_result')
      .map((c: any) => ({ text: typeof c.content === 'string' ? c.content : c.content.map((p: any) => p.text).join(''), failed: c.is_error === true }))
  const names = (): string[] => fake.messages[0].tools.map((t: any) => t.name)
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'aiwf project '))
    asked.length = ended.length = 0
    writeFileSync(join(folder, 'CLAUDE.md'), 'ZEBRA project memory')
    writeFileSync(join(folder, 'a.txt'), 'one')
  })
  afterEach(() => rmSync(folder, { recursive: true, force: true, maxRetries: 5 }))

  it("offers exactly the step's own tools, whatever the person has set up", async () => {
    fake.answer = (_b, n) => (n === 1 ? { text: 'Let me look.', ...uses('mcp__app__jira_get') } : { text: 'The file.' })
    expect(await code.run(call({ tools: bench() }))).toBe('The file.')
    expect(calls).toEqual([['jira_get', { key: 'A-1' }]])
    expect(results()).toEqual([{ text: 'Ticket: fix the login', failed: false }])
    expect(names()).toEqual(['mcp__app__jira_get'])
    expect(fake.messages[0].system.at(-1).text).toBe('SYSTEM')
    expect(JSON.stringify(fake.messages)).not.toMatch(/zebra/i)
    expect(readdirSync(config)).not.toContain('hook-ran')
    expect(spent()).toEqual({ costUsd: 0.016, inputTokens: 2000, outputTokens: 400 })
  })
  it('passes on a failed tool and a very long answer as they are', async () => {
    fake.answer = (_b, n) => (n === 1 ? { tools: [...uses('mcp__app__jira_get').tools, ...uses('mcp__app__jira_get', { key: 'long' }).tools] } : { text: 'The file.' })
    await code.run(call({ tools: bench((_n, { key }) => (key === 'long' ? { text: 'س'.repeat(80_000), failed: false } : { text: 'No such ticket', failed: true })) }))
    // Claude Code sometimes adds line breaks around it.
    expect(results().map((r) => [r.text.trim().length, r.failed])).toEqual([[14, true], [80_000, false]])
  })
  it('edits files in the project folder, asks before a command, and says how it went', async () => {
    const file = join(folder, 'a.txt')
    fake.answer = (_b, n) =>
      [uses('Read', { file_path: file }), uses('Edit', { file_path: file, old_string: 'one', new_string: 'two' }), uses('Bash', { command: 'node -e "console.log(6*7)"', description: 'Counts' }), { text: 'The file.' }][n - 1]!
    expect(await code.run(call({ tools: bench(undefined, project()) }))).toBe('The file.')
    expect(readFileSync(file, 'utf8')).toBe('two')
    expect(asked).toEqual([{ kind: 'run', id: 'toolu_3_0', command: 'node -e "console.log(6*7)"', fields: [{ label: 'Command', value: 'node -e "console.log(6*7)"' }, { label: 'What for', value: 'Counts' }] }])
    expect(commands).toEqual(['node -e "console.log(6*7)"'])
    expect(ended).toEqual([['toolu_1_0', true], ['toolu_2_0', true], ['toolu_3_0', true]])
    expect(results().at(-1)!.text.trim()).toBe('42')
    expect(names().sort()).toEqual(['Bash', 'Edit', 'Glob', 'Grep', 'Read', 'Write', 'mcp__app__jira_get'])
    expect(notices).toEqual(expect.arrayContaining(['Reading a.txt', 'Editing a.txt', 'Running node -e "console.log(6*7)"']))
    expect(JSON.stringify(fake.messages[0].system)).toContain('SYSTEM')
    expect(JSON.stringify(fake.messages)).not.toMatch(/zebra/i)
  })
  it('does what the person decides', async () => {
    const file = join(folder, 'b.txt')
    fake.answer = (_b, n) => [uses('Write', { file_path: file, content: 'new' }), uses('Bash', { command: 'node -v' }), { text: 'Not done.' }][n - 1]!
    const access = project({ edit: 'ask', run: 'allow' }, () => ({ allow: false, reason: 'Not this file' }))
    expect(await code.run(call({ tools: bench(undefined, access) }))).toBe('Not done.')
    expect(asked.map((a) => [a.kind, a.fields])).toEqual([['edit', [{ label: 'File', value: 'b.txt' }, { label: 'New content', value: 'new' }]]])
    expect(existsSync(file)).toBe(false)
    expect(results()[0]).toMatchObject({ failed: true, text: expect.stringContaining('They said: Not this file') })
    expect(results()[1]!.text).toMatch(/^v\d+/)
    expect(ended[0]).toEqual(['toolu_1_0', false])
  })
  it('asks before something is sent, even when commands are allowed', async () => {
    const sending = ['cd . && git push origin x', 'curl http://127.0.0.1:9', 'sh -c "scp a.txt nowhere.invalid:"', 'gh pr view 1']
    fake.answer = (_b, n) => (sending[n - 1] ? uses('Bash', { command: sending[n - 1] }) : { text: 'Done.' })
    await code.run(call({ tools: bench(undefined, project({ run: 'allow' }, () => ({ allow: false, reason: '' }))) }))
    expect(asked.map((a) => a.command)).toEqual(sending)
    expect(results().map((r) => r.failed)).toEqual([true, true, true, true])
  })
  it('only reads when that is all it may do, and stays inside the folder', async () => {
    const outside = join(config, 'secret.txt')
    writeFileSync(outside, 'GIRAFFE')
    fake.answer = (_b, n) => (n === 1 ? uses('Read', { file_path: outside }) : { text: 'Done.' })
    await code.run(call({ tools: bench(undefined, project({ edit: null, run: null })) }))
    expect(names().sort()).toEqual(['Glob', 'Grep', 'Read', 'mcp__app__jira_get'])
    expect(results()[0]!.failed).toBe(true)
    expect(JSON.stringify(fake.messages)).not.toContain('GIRAFFE')
  })
  it('keeps keys away from the commands that a model runs', async () => {
    fake.answer = (_b, n) => (n === 1 ? uses('Bash', { command: 'echo "[$ANTHROPIC_API_KEY][$ANTHROPIC_AUTH_TOKEN]"' }) : { text: 'Done.' })
    await direct('claude', fake.url).run(call({ tools: bench(undefined, project({ run: 'allow' })) }))
    expect(results()[0]!.text.trim()).toBe('[][]')
    expect(fake.requests.every((r) => r.key === 'fake-key')).toBe(true)
  })
  it('works in a project with other providers too, and counts their cost itself', async () => {
    fake.answer = (_b, n) => (n === 1 ? uses('Read', { file_path: join(folder, 'a.txt') }) : { text: 'Done.' })
    const adapter = direct('deepseek', fake.url)
    expect(await adapter.run(call({ model: 'deepseek-v4-pro', effort: 'max', tools: bench(undefined, project()) }))).toBe('Done.')
    expect(new Set(fake.requests.map((r) => `${r.path} ${r.key} ${r.body.model}`))).toEqual(new Set(['/anthropic/v1/messages fake-key deepseek-v4-pro']))
    expect(fake.messages[0].output_config).toEqual({ effort: 'max' })
    expect(spent()).toEqual({ costUsd: Number((2 * costUsd('deepseek', 'deepseek-v4-pro', { input: 1000, output: 200 })!).toFixed(6)), inputTokens: 2000, outputTokens: 400 })
    fake.requests.length = 0
    fake.answer = () => ({ ...uses('Read', { file_path: join(folder, 'a.txt') }), usage: { input_tokens: 100_000 } })
    expect((await fails(adapter.run(call({ model: 'deepseek-v4-pro', effort: 'off', maxCostUsd: 0.2, tools: bench(undefined, project()) })))).message).toContain('reached its limit of $0.2')
    expect(fake.messages.length).toBeLessThan(12) // The fake model answers within milliseconds. Real ones take seconds.
  })
  it('works in a project with Qwen, and explains a wrong key', async () => {
    fake.answer = (_b, n) => (n === 1 ? uses('Read', { file_path: join(folder, 'a.txt') }) : { text: 'Done.' })
    const ask = (effort: string): Promise<string> => direct('qwen', fake.url).run(call({ model: 'qwen3.8-max', effort, tools: bench(undefined, project()) }))
    expect(await ask('low')).toBe('Done.')
    expect(fake.requests[0]).toMatchObject({ path: '/qwen/apps/anthropic/v1/messages', key: 'fake-key', body: { model: 'qwen3.8-max', output_config: { effort: 'low' } } })
    fake.answer = () => ({ status: 403, raw: { message: 'invalid api-key', type: 'authentication_error', param: null, code: null } })
    expect((await fails(ask('off'))).message).toBe('Qwen did not accept the API key. Check it on the Models screen.')
    expect(fake.messages.at(-1).thinking).not.toMatchObject({ type: 'enabled' })
  })
  it('works in a project with a local model', async () => {
    await direct('local', fake.url, '').run(call({ model: 'qwen3', effort: null, tools: bench(undefined, project()) }))
    expect(fake.requests[0]).toMatchObject({ path: '/v1/messages', body: { model: 'qwen3' } })
    expect(fake.messages[0].output_config).toBeUndefined()
    expect(fake.messages[0].thinking?.type ?? 'disabled').toBe('disabled')
    expect(spent().costUsd).toBe(0)
  })
  it('does not start over by itself once it has done something', async () => {
    fake.answer = (_b, n) => (n === 1 ? uses('mcp__app__jira_get') : { status: 529 })
    const error = await fails(code.run(call({ tools: bench() })))
    expect([error.retry, calls.length]).toEqual([false, 1])
  }, 60_000)
})
