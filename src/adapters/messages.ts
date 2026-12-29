import Anthropic from '@anthropic-ai/sdk'
import { StepError, type StepCall } from '../engine/runner'
import { DEFAULT_ADDRESS, qwenRegion, type Connection, type Model, type Provider } from '../shared/connection'
import { runClaudeCode } from './claude-code'
import { declined, explainStatus, late, lost } from './errors'
import type { Check, ModelAdapter } from './index'
import { Meter, cutOff, guessTokens, maxOutput } from './prices'

/** Providers keep what they have just read for at least five minutes, and charge less for it. */
export const REMEMBERED_MS = 4 * 60_000

/** Claude, DeepSeek, Qwen and Ollama all accept the Claude Messages format. Only the address and a few settings differ. */
export function messagesAdapter(connection: Connection & { provider: Exclude<Provider, 'openai' | 'grok'> }, key: string, servers: Servers = SERVERS): ModelAdapter {
  const { provider, name } = connection
  const region = servers.qwen ?? qwenRegion(connection.address).address
  const address = provider === 'local' ? (connection.address ?? DEFAULT_ADDRESS) : provider === 'qwen' ? `${region}/apps/anthropic` : servers[provider].messages
  // Ollama ignores the key, but the SDK needs one.
  const client = new Anthropic({ apiKey: key || 'none', baseURL: address, maxRetries: 2 })
  const explain = (error: unknown, model = ''): Error => explainError(error, name, model, key)

  async function run(call: StepCall): Promise<string> {
    // Working in a project folder needs a program that is made for it. Claude Code can use other models too.
    if (call.tools?.project) return runClaudeCode(call, connection, { address, key })
    const model = connection.models.find((m) => m.id === call.model)
    const tools = call.tools?.tools.map((t) => ({ name: t.name, description: t.description, input_schema: { ...t.input, type: 'object' as const } }))
    const meter = new Meter(provider, call.model, call.onUsed)
    // Nothing in here is ever changed, only added to. The models' own notes only stay valid that way.
    const messages: Anthropic.MessageParam[] = [{ role: 'user', content: call.prompt }]
    let input = guessTokens(call.system + call.prompt + JSON.stringify(tools ?? ''))
    let seen = { tokens: 0, at: 0 }

    for (;;) {
      const cached = Date.now() - seen.at < REMEMBERED_MS ? seen.tokens : 0
      const limit = maxOutput({ provider, model: call.model, input, cached, spent: meter.spent, maxCostUsd: call.maxCostUsd, modelMax: model?.maxOutput ?? 32_000 })
      const { message, text } = await call.request(async () => {
        let text = ''
        try {
          const stream = client.messages.stream(
            {
              model: call.model,
              max_tokens: limit.tokens,
              system: call.system,
              messages,
              ...(tools?.length ? { tools } : {}),
              // Each round sends everything again. This makes Claude charge much less for the part it already knows.
              ...(tools?.length && provider === 'claude' ? { cache_control: { type: 'ephemeral' as const } } : {}),
              ...effortSettings(provider, model, call.effort)
            },
            { signal: call.signal }
          )
          stream.on('text', (part) => call.onText((text += part)))
          return { message: await stream.finalMessage(), text }
        } catch (error) {
          throw explain(error, call.model)
        }
      })
      const { usage } = message
      const used = {
        input: usage.input_tokens,
        cached: usage.cache_read_input_tokens ?? 0,
        written: usage.cache_creation_input_tokens ?? 0,
        output: usage.output_tokens
      }
      meter.add(used)
      // No automatic switch to another model here: the person chose this one, so they decide what happens next.
      if (message.stop_reason === 'refusal') throw declined(model?.name ?? call.model)
      if (message.stop_reason === 'model_context_window_exceeded') throw new StepError('The files are too long for this model.')
      if (message.stop_reason === 'max_tokens') throw cutOff(limit.byCost, call.maxCostUsd)
      if (message.stop_reason !== 'tool_use' || !call.tools) return text

      const results: Anthropic.ToolResultBlockParam[] = []
      for (const part of message.content) {
        if (part.type !== 'tool_use') continue
        const { text, failed } = await call.tools.call(part.name, part.input)
        results.push({ type: 'tool_result', tool_use_id: part.id, content: text, ...(failed ? { is_error: true } : {}) })
      }
      messages.push({ role: 'assistant', content: message.content }, { role: 'user', content: results })
      // Only what the provider said it remembers is counted as cheap.
      seen = { tokens: used.cached + used.written, at: Date.now() }
      input = used.input + seen.tokens + used.output + guessTokens(results.map((r) => r.content).join(''))
    }
  }

  async function check(): Promise<Check> {
    try {
      if (provider === 'claude') return { account: 'API key', billing: 'usage', models: await claudeModels(client) }
      if (provider === 'deepseek') {
        return { account: 'API key', billing: 'usage', models: await deepseekModels(servers.deepseek.models, key) }
      }
      if (provider === 'qwen') {
        // Alibaba forbids its plans for anything that runs by itself, and can close the account for it.
        if (key.startsWith('sk-sp-')) throw new StepError('This key belongs to a Coding Plan or Token Plan. Alibaba does not allow those for workflows. Use a normal, pay-as-you-go key.')
        return { account: `API key, ${qwenRegion(connection.address).name}`, billing: 'usage', models: await qwenModels(region, key) }
      }
      return { account: address, billing: 'free', models: await ollamaModels(address) }
    } catch (error) {
      throw explain(error)
    }
  }
  return { run, check }
}

/** `qwen` replaces the address of the region, for tests. */
interface Servers { claude: { messages: string }; deepseek: { messages: string; models: string }; qwen?: string }
export const SERVERS: Servers = {
  claude: { messages: 'https://api.anthropic.com' },
  deepseek: { messages: 'https://api.deepseek.com/anthropic', models: 'https://api.deepseek.com/models' }
}

function effortSettings(
  provider: Connection['provider'],
  model: Model | undefined,
  effort: string | null
): Pick<Anthropic.MessageStreamParams, 'thinking' | 'output_config'> {
  // Newer levels can appear before the SDK knows them, and local models name their own.
  const level = { output_config: { effort: effort as 'high' } }
  if (provider === 'claude') {
    return { ...(model?.adaptive ? { thinking: { type: 'adaptive' } } : {}), ...(effort ? level : {}) }
  }
  if (!effort) return {}
  if (effort === 'off') return { thinking: { type: 'disabled' } }
  // Qwen would think less with a budget, and does without one.
  if (provider === 'qwen') return { thinking: { type: 'enabled' } as Anthropic.ThinkingConfigEnabled, ...(effort === 'on' ? {} : level) }
  // Both other servers ignore the budget, but the format asks for one.
  return { thinking: { type: 'enabled', budget_tokens: 1024 }, ...(effort === 'on' ? {} : level) }
}

// Which models can be used, and with which effort levels. None of these requests cost anything.

async function claudeModels(client: Anthropic): Promise<Model[]> {
  const models: Model[] = []
  for await (const m of client.models.list({ limit: 100 })) {
    const effort = m.capabilities?.effort
    models.push({
      id: m.id,
      name: m.display_name,
      efforts: effort?.supported ? (['low', 'medium', 'high', 'xhigh', 'max'] as const).filter((l) => effort[l]?.supported) : [],
      maxOutput: m.max_tokens ?? undefined,
      adaptive: m.capabilities?.thinking.types.adaptive.supported,
      tools: true
    })
  }
  return models
}

async function getJson(url: string, init: RequestInit = {}): Promise<any> {
  const response = await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) })
  if (!response.ok) {
    const body = await response.json().catch(() => undefined)
    throw Anthropic.APIError.generate(response.status, body, undefined, response.headers)
  }
  return response.json()
}

async function deepseekModels(url: string, key: string): Promise<Model[]> {
  const { data } = await getJson(url, { headers: { authorization: `Bearer ${key}` } })
  return data.map((m: any): Model => {
    const levels: string[] = m.effort?.supported_levels ?? []
    return {
      id: m.id,
      name: m.name ?? m.id,
      efforts: levels.length ? ['off', ...levels] : [],
      defaultEffort: m.effort?.default_level,
      maxOutput: m.max_output_tokens,
      tools: true
    }
  })
}

/** Alibaba only lists the ids of its models, and those of many others. From its documentation in December 2026. */
const QWEN: [id: string, name: string, efforts: string[], defaultEffort: string, maxOutput?: number][] = [
  ['qwen4-max', 'Qwen4 Max', ['off', 'low', 'high', 'xhigh'], 'high', 262_144],
  ['qwen3.8-max', 'Qwen3.8 Max', ['off', 'low', 'medium', 'xhigh'], 'xhigh', 128_000],
  ['qwen3.8-flash', 'Qwen3.8 Flash', ['off', 'low', 'medium', 'xhigh'], 'xhigh', 128_000],
  ['qwen3.7-max', 'Qwen3.7 Max', ['off', 'on'], 'on'],
  ['qwen3.7-plus', 'Qwen3.7 Plus', ['off', 'on'], 'on', 128_000],
  ['qwen3.7-flash', 'Qwen3.7 Flash', ['off', 'on'], 'on', 64_000]
]

async function qwenModels(region: string, key: string): Promise<Model[]> {
  const { data } = await getJson(`${region}/compatible-mode/v1/models`, { headers: { authorization: `Bearer ${key}` } })
  const ids: string[] = data.map((m: { id: string }) => m.id)
  const version = (id: string): number => Number(/^qwen(\d+(?:\.\d+)?)-(?:max|plus|flash)$/.exec(id)?.[1] ?? 0)
  const newest = version(QWEN[0]![0])
  return [
    // Newer ones come first, without a choice of effort.
    ...ids.filter((id) => version(id) > newest).sort((a, b) => version(b) - version(a)).map((id) => ({ id, name: id, efforts: [], tools: true })),
    ...QWEN.filter(([id]) => ids.includes(id)).map(([id, name, efforts, defaultEffort, maxOutput]) => ({ id, name, efforts, defaultEffort, maxOutput, tools: true }))
  ]
}

async function ollamaModels(address: string): Promise<Model[]> {
  const { models: installed } = await getJson(`${address}/api/tags`)
  const models: Model[] = []
  for (const { name } of installed as { name: string }[]) {
    const details = await getJson(`${address}/api/show`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: name })
    })
    // Models that only turn text into numbers cannot do a step.
    if (details.capabilities && !details.capabilities.includes('completion')) continue
    const level = (value: unknown): string => (value === true ? 'on' : value === false ? 'off' : String(value))
    const values: unknown[] = details.thinking?.values ?? []
    models.push({
      id: name,
      name,
      // A single value means there is nothing to choose.
      efforts: values.length > 1 ? values.map(level) : [],
      defaultEffort: details.thinking ? level(details.thinking.default) : undefined,
      ...(details.capabilities ? { tools: details.capabilities.includes('tools') } : {})
    })
  }
  return models
}

function explainError(error: unknown, name: string, model: string, key: string): Error {
  if (error instanceof StepError || error instanceof Anthropic.APIUserAbortError) return error
  if (error instanceof Anthropic.APIConnectionTimeoutError) return late(name)
  if (error instanceof Anthropic.APIError && error.status) {
    const body = error.error as { error?: { message?: string } | string; message?: string } | undefined
    const said = typeof body?.error === 'string' ? body.error : (body?.error?.message ?? body?.message ?? '')
    return explainStatus(name, error.status, said, model, key)
  }
  return lost(name, name.startsWith('Ollama') ? ' Is Ollama running?' : '')
}
