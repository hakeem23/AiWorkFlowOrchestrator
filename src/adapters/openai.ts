import OpenAI from 'openai'
import { StepError, type StepCall } from '../engine/runner'
import { withReading } from '../gateway/reading'
import { withWorking } from '../gateway/working'
import type { Connection, Model } from '../shared/connection'
import { runCodex } from './codex'
import { declined, explainStatus, late, lost } from './errors'
import type { Check, ModelAdapter } from './index'
import { REMEMBERED_MS } from './messages'
import { Meter, cutOff, guessTokens, maxOutput } from './prices'

type Item = OpenAI.Responses.ResponseInputItem
type Response = OpenAI.Responses.Response

const LOW = ['low', 'medium', 'high', 'xhigh', 'max']
/** OpenAI only lists the ids of its models, so the rest is written down here. From its model pages in December 2026. */
const MODELS: [id: string, name: string, efforts: string[]][] = [
  ['gpt-6.3-astra', 'GPT-6.3 Astra', LOW],
  ['gpt-6.2-sol', 'GPT-6.2 Sol', LOW],
  ['gpt-6.1-terra', 'GPT-6.1 Terra', ['none', ...LOW]],
  ['gpt-6-luna', 'GPT-6 Luna', ['none', ...LOW]],
  ['gpt-5.6-sol', 'GPT-5.6 Sol', ['none', ...LOW]],
  ['gpt-5.6-terra', 'GPT-5.6 Terra', ['none', ...LOW]],
  ['gpt-5.6-luna', 'GPT-5.6 Luna', ['none', ...LOW]],
  ['gpt-5.5', 'GPT-5.5', ['none', 'low', 'medium', 'high', 'xhigh']]
]
const MAX_OUTPUT = 128_000

/** For OpenAI and for Grok, which speaks the same format. */
export function openaiAdapter(connection: Connection, key: string, address?: string): ModelAdapter {
  const { name, provider } = connection
  const isGrok = provider === 'grok'
  // The organization and project come with the key. The package would also look for them in the environment.
  const client = new OpenAI({ apiKey: key, baseURL: address ?? (isGrok ? 'https://api.x.ai/v1' : 'https://api.openai.com/v1'), organization: null, project: null, maxRetries: 2 })
  const explain = (error: unknown, model = ''): Error => explainError(error, name, model, key)

  async function run(call: StepCall): Promise<string> {
    const project = call.tools?.project
    // Codex is made for changing files and running commands. Grok gets tools of this app for that.
    if (!isGrok && project && (project.edit || project.run)) return runCodex(call, connection, { key, address })
    const model = connection.models.find((m) => m.id === call.model)
    const bench = call.tools && (isGrok ? withWorking(call.tools, call) : withReading(call.tools, call.onNotice))
    const tools = bench?.tools.map((t) => ({ type: 'function' as const, name: t.name, description: t.description, parameters: t.input, strict: false }))
    const meter = new Meter(provider, call.model, call.onUsed)
    const items: Item[] = [{ role: 'user', content: call.prompt }]
    let input = guessTokens(call.system + call.prompt + JSON.stringify(tools ?? ''))
    let seen = { tokens: 0, at: 0 }

    for (;;) {
      const cached = Date.now() - seen.at < REMEMBERED_MS ? seen.tokens : 0
      const limit = maxOutput({
        provider,
        model: call.model,
        input,
        cached,
        spent: meter.spent,
        maxCostUsd: call.maxCostUsd,
        modelMax: model?.maxOutput ?? MAX_OUTPUT
      })
      const response = await call.request(async () => {
        try {
          const stream = await client.responses.create(
            {
              model: call.model,
              instructions: call.system,
              input: items,
              max_output_tokens: limit.tokens,
              stream: true,
              // Nothing is kept at the provider. So the model's own notes have to travel back and forth, encrypted.
              store: false,
              include: ['reasoning.encrypted_content'],
              ...(tools?.length ? { tools } : {}),
              ...(call.effort ? { reasoning: { effort: call.effort as OpenAI.ReasoningEffort } } : {})
            },
            { signal: call.signal }
          )
          let text = ''
          let last: Response | undefined
          for await (const event of stream) {
            if (event.type === 'response.output_text.delta') call.onText((text += event.delta))
            if (event.type === 'response.output_item.done' && event.item.type === 'message') text = ''
            if (event.type === 'response.completed' || event.type === 'response.incomplete' || event.type === 'response.failed') last = event.response
          }
          call.signal.throwIfAborted()
          if (!last) throw lost(name)
          if (last.status === 'failed') throw failed(last, name, model?.name ?? call.model)
          return last
        } catch (error) {
          throw explain(error, call.model)
        }
      })
      const { usage, output } = response
      const read = usage?.input_tokens ?? 0
      const known = usage?.input_tokens_details?.cached_tokens ?? 0
      const written = usage?.input_tokens_details?.cache_write_tokens ?? 0
      meter.add({ input: read - known - written, cached: known, written, output: usage?.output_tokens ?? 0 }, costSaid(usage))

      const parts = output.flatMap((item) => (item.type === 'message' && item.phase !== 'commentary' ? item.content : []))
      const reason = response.incomplete_details?.reason
      if (reason === 'content_filter' || parts.some((p) => p.type === 'refusal')) throw declined(model?.name ?? call.model)
      if (response.status === 'incomplete') {
        if (reason === 'max_output_tokens') throw cutOff(limit.byCost, call.maxCostUsd)
        throw new StepError(`${name} stopped before the answer was complete.${reason ? ` Reason: ${reason}.` : ''}`)
      }
      const calls = output.filter((item) => item.type === 'function_call')
      if (!calls.length || !bench) return parts.map((p) => (p.type === 'output_text' ? p.text : '')).join('')

      items.push(...(output as Item[]))
      const results: string[] = []
      for (const { call_id, name: tool, arguments: text } of calls) {
        const values = parsed(text)
        const result = values === undefined ? 'The arguments of this call were not valid JSON. Try again.' : (await bench.call(tool, values)).text
        results.push(result)
        items.push({ type: 'function_call_output', call_id, output: result })
      }
      seen = { tokens: known + written, at: Date.now() }
      input = read + (usage?.output_tokens ?? 0) + guessTokens(results.join(''))
    }
  }

  async function check(): Promise<Check> {
    try {
      if (isGrok) return { account: 'API key', billing: 'usage', models: grokModels(await client.get('/language-models')) }
      const ids: string[] = []
      for await (const { id } of client.models.list()) ids.push(id)
      return { account: 'API key', billing: 'usage', models: modelsFrom(ids) }
    } catch (error) {
      throw explain(error)
    }
  }
  return { run, check }
}

/** Grok says what a request cost, in parts of a dollar that are ten billion times smaller. */
function costSaid(usage: object | undefined): number | undefined {
  const { cost_in_usd_ticks: ticks } = (usage ?? {}) as { cost_in_usd_ticks?: unknown }
  return typeof ticks === 'number' ? ticks / 1e10 : undefined
}

/** For models whose list does not say it. */
const GROK_EFFORTS: Record<string, string[]> = {
  'grok-4.7': ['low', 'medium', 'high', 'xhigh'],
  'grok-4.6': ['low', 'medium', 'high', 'xhigh'],
  'grok-4.5': ['low', 'medium', 'high'],
  'grok-4.3': ['none', 'low', 'medium']
}

interface GrokModel { id: string; created?: number; output_modalities?: string[]; capabilities?: { reasoning_effort?: string[]; default_reasoning_effort?: string } }
function grokModels(list: unknown): Model[] {
  const { models, data } = list as { models?: GrokModel[]; data?: GrokModel[] }
  return (models ?? data ?? [])
    // The models that start several agents only work with tools of Grok itself.
    .filter((m) => (m.output_modalities ?? ['text']).includes('text') && !m.id.includes('multi-agent'))
    .sort((a, b) => (b.created ?? 0) - (a.created ?? 0))
    .map(({ id, capabilities }) => ({
      id,
      name: id.replace(/^grok-/, 'Grok '),
      efforts: capabilities?.reasoning_effort ?? GROK_EFFORTS[id] ?? [],
      defaultEffort: capabilities?.default_reasoning_effort ?? (id === 'grok-4.3' ? 'low' : 'high'),
      maxOutput: MAX_OUTPUT,
      tools: true
    }))
}

/** The models in the list above that this key can use. Newer ones come first, without a choice of effort. */
function modelsFrom(ids: string[]): Model[] {
  const known = MODELS.filter(([id]) => ids.includes(id))
  const version = (id: string): number => {
    const [, major, minor = '0'] = /^gpt-(\d+)(?:\.(\d+))?(-[a-z]+)?$/.exec(id) ?? []
    return major ? Number(major) * 100 + Number(minor) : 0
  }
  const newest = version(MODELS[0]![0])
  const newer = ids.filter((id) => version(id) > newest).sort((a, b) => version(b) - version(a))
  return [
    ...newer.map((id) => ({ id, name: id, efforts: [], tools: true })),
    ...known.map(([id, name, efforts]) => ({ id, name, efforts, defaultEffort: 'medium', maxOutput: MAX_OUTPUT, tools: true }))
  ]
}

function parsed(text: string): unknown {
  try {
    return JSON.parse(text || '{}')
  } catch {
    return undefined
  }
}

function failed({ error }: Response, name: string, model: string): StepError {
  if (error?.code === 'server_error' || error?.code === 'rate_limit_exceeded') return new StepError(`${name} has a problem right now. It said: ${error.message}`, true)
  if (error?.code === 'bio_policy' || error?.code === 'misalignment_policy_violation') return declined(model)
  return new StepError(`${name} could not finish.${error ? ` It said: ${error.message}` : ''}`)
}

function explainError(error: unknown, name: string, model: string, key: string): Error {
  if (error instanceof StepError || error instanceof OpenAI.APIUserAbortError) return error
  if (error instanceof OpenAI.APIConnectionTimeoutError) return late(name)
  if (error instanceof OpenAI.APIError && error.status) {
    const body = error.error as { message?: string } | string | undefined
    const said = typeof body === 'string' ? body : (body?.message ?? '')
    // Waiting does not help here, although it has the same number as "too many requests".
    if (error.type === 'insufficient_quota' || /credit_balance_exhausted|spend_limit_exceeded|insufficient_quota/.test(error.code ?? '')) {
      return new StepError(`${name} says that there is no credit left, or that a spending limit was reached. Check the billing page of your account.`)
    }
    return explainStatus(name, error.status, said, model, key)
  }
  // Errors inside a stream have no number, but say what they are.
  if (error instanceof OpenAI.APIError && error.code) return new StepError(`${name} could not finish. It said: ${error.message}`, /server|overloaded|rate_limit/.test(error.code))
  return lost(name)
}
