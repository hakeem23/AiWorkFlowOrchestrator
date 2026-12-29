import { expect } from 'vitest'
import type { ModelAdapter } from '../src/adapters/index'
import { messagesAdapter } from '../src/adapters/messages'
import { StepError, type ProjectAccess, type StepCall, type ToolResult, type Used, type Workbench } from '../src/engine/runner'
import type { Provider } from '../src/shared/connection'

// What the tests of the adapters share: a step as the engine would start it, and what came out of it.

export const texts: string[] = []
export const notices: string[] = []
export const commands: string[] = []
export const used: Used[] = []
export const call = (o: Partial<StepCall> = {}): StepCall => {
  texts.length = notices.length = commands.length = used.length = 0
  return {
    model: 'claude-opus-5-6', effort: 'high', system: 'SYSTEM', prompt: 'PROMPT سؤال', maxCostUsd: 2, tools: null,
    signal: new AbortController().signal, onText: (t) => texts.push(t), onNotice: (n) => notices.push(n),
    onCommand: async (c) => void commands.push(c), onUsed: (u) => used.push(u), request: (work) => work(), ...o
  }
}
export const spent = (): Used => ({
  costUsd: Number(used.reduce((sum, u) => sum + (u.costUsd ?? NaN), 0).toFixed(6)),
  inputTokens: used.reduce((sum, u) => sum + u.inputTokens, 0),
  outputTokens: used.reduce((sum, u) => sum + u.outputTokens, 0)
})
/** The tools of a step, as the gateway would offer them. */
export const calls: [string, unknown][] = []
export const bench = (answer: (name: string, input: any) => ToolResult = () => ({ text: 'Ticket: fix the login', failed: false }), project: ProjectAccess | null = null): Workbench => {
  calls.length = 0
  return {
    tools: [{ name: 'jira_get', description: 'Reads a ticket', input: { type: 'object', properties: { key: { type: 'string' } } } }],
    call: async (name, input) => (calls.push([name, input]), answer(name, input)),
    project, files: [], finish: async () => [], close: async () => {}
  }
}
export const uses = (name: string, input: object = { key: 'A-1' }): { tools: { name: string; input: object }[] } => ({ tools: [{ name, input }] })
export const fails = async (work: Promise<unknown>): Promise<StepError> => {
  const error = await work.then(() => null, (e) => e)
  expect(error).toBeInstanceOf(StepError)
  return error
}
export const direct = (provider: Exclude<Provider, 'openai' | 'grok'>, url: string, key = 'fake-key'): ModelAdapter => {
  const names = { claude: 'Claude API', deepseek: 'DeepSeek', qwen: 'Qwen', local: 'Ollama' }
  const connection = {
    id: 'x', name: names[provider], provider, signIn: provider === 'local' ? 'url' as const : 'key' as const, address: url,
    models: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', efforts: ['low', 'high'], maxOutput: 128000, adaptive: true }]
  }
  return messagesAdapter(connection, key, { claude: { messages: url }, deepseek: { messages: `${url}/anthropic`, models: `${url}/models` }, qwen: `${url}/qwen` })
}
