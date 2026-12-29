import { StepError, type Used } from '../engine/runner'
import type { Provider } from '../shared/connection'

/** US dollars per million tokens. */
export interface Price {
  input: number
  output: number
  /** Input that the provider had already seen, and charges less for. */
  cached: number
  /** Input that the provider keeps for the next request, and charges a little more for. */
  written: number
}

export interface Usage {
  input: number
  output: number
  cached?: number
  written?: number
}

// From the providers' price pages in December 2026. A model that is not listed shows tokens instead of a cost.
const CLAUDE: Record<string, [input: number, output: number, cached: number]> = {
  'claude-fable-5-2': [8, 40, 0.2],
  'claude-fable-5-1': [10, 50, 0.25],
  'claude-fable-5': [10, 50, 1],
  'claude-opus-5-6': [4, 20, 0.2],
  'claude-opus-5-5': [4, 20, 0.2],
  'claude-opus-5': [5, 25, 0.5],
  'claude-opus-4-8': [5, 25, 0.5],
  'claude-opus-4-7': [5, 25, 0.5],
  'claude-opus-4-6': [5, 25, 0.5],
  'claude-sonnet-5-6': [2, 10, 0.1],
  'claude-sonnet-5-5': [2, 10, 0.1],
  'claude-sonnet-5': [2, 10, 0.2],
  'claude-sonnet-4-6': [3, 15, 0.3],
  'claude-haiku-5-5': [0.1, 0.5, 0.01],
  'claude-haiku-4-5': [1, 5, 0.1]
}
const OPENAI: Record<string, [input: number, output: number, cached: number]> = {
  'gpt-6.3-astra': [8, 40, 0.4],
  'gpt-6.2-astra': [8, 40, 0.4],
  'gpt-6.2-sol': [2, 10, 0.1],
  'gpt-6.1-sol': [2, 10, 0.1],
  'gpt-6.1-terra': [1, 5, 0.05],
  'gpt-6-astra': [10, 50, 1],
  'gpt-6-sol': [2, 10, 0.2],
  'gpt-6-luna': [0.1, 0.5, 0.01],
  'gpt-5.6-sol': [5, 30, 0.5],
  'gpt-5.6-terra': [2, 12, 0.2],
  'gpt-5.6-luna': [0.2, 1.2, 0.02],
  'gpt-5.5': [5, 30, 0.5]
}
const DEEPSEEK: Record<string, [input: number, output: number, cached: number]> = {
  'deepseek-flash': [0.3, 1.2, 0.006],
  'deepseek-v4-pro': [1.32, 3.96, 0.044]
}

// Above 200,000 tokens to read, everything costs twice as much.
const GROK: Record<string, [input: number, output: number, cached: number]> = {
  'grok-4.7': [2, 6, 0.5],
  'grok-4.6': [2, 6, 0.5],
  'grok-4.5': [2, 6, 0.3],
  'grok-4.3': [1.25, 2.5, 0.2],
  'grok-4.20-0309-reasoning': [1.25, 2.5, 0.2],
  'grok-4.20-0309-non-reasoning': [1.25, 2.5, 0.2]
}
// Prices in Singapore, for up to so many thousand tokens to read. What Qwen has seen before costs a fifth.
const QWEN: Record<string, [upTo: number, input: number, output: number][]> = {
  'qwen4-max': [[1000, 1.5, 4.5]],
  'qwen3.8-max': [[1000, 2, 6]],
  'qwen3.7-max': [[1000, 2.5, 7.5]],
  'qwen3.7-plus': [[256, 0.4, 1.6], [1000, 1.2, 4.8]],
  'qwen3.8-flash': [[1000, 0.15, 0.47]],
  'qwen3.7-flash': [[32, 0.03, 0.13], [256, 0.1, 0.4], [1000, 0.2, 0.8]]
}

export function priceOf(provider: Provider, model: string, inputTokens: number, at: Date): Price | null {
  const tiers = provider === 'qwen' && Object.hasOwn(QWEN, model) && QWEN[model]
  if (tiers) {
    const [, input, output] = tiers.find(([upTo]) => inputTokens <= upTo * 1000) ?? tiers.at(-1)!
    return { input, output, cached: input / 5, written: input * 1.25 }
  }
  const table = { claude: CLAUDE, openai: OPENAI, grok: GROK, deepseek: DEEPSEEK, qwen: {}, local: {} }[provider]
  // Some models are also offered under a name that ends with their date.
  const id = model.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '')
  if (!Object.hasOwn(table, id)) return null
  const [input, output, cached] = (table as typeof CLAUDE)[id]!
  const price = (factor: number, outputFactor = factor, writing = 1.25): Price => ({
    input: input * factor,
    output: output * outputFactor,
    cached: cached * factor,
    written: input * factor * writing
  })
  // Haiku 5.5 costs five times as much for prompts above 100,000 tokens.
  if (provider === 'claude') return price(id === 'claude-haiku-5-5' && inputTokens > 100_000 ? 5 : 1)
  if (provider === 'openai') return inputTokens > 272_000 ? price(2, 1.5) : price(1)
  if (provider === 'grok') return price(inputTokens >= 200_000 ? 2 : 1, undefined, 1)
  // DeepSeek costs half outside 01:00-04:00 and 06:00-10:00 UTC on weekdays. Chinese holidays are not taken into account.
  const hour = at.getUTCHours()
  const busy = at.getUTCDay() % 6 !== 0 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10))
  return price(busy ? 1 : 0.5, undefined, 1)
}

const total = ({ input, cached = 0, written = 0 }: Usage): number => input + cached + written

/** The estimated cost of an answer, or null when the price is not known. */
export function costUsd(provider: Provider, model: string, usage: Usage, at = new Date()): number | null {
  if (provider === 'local') return 0
  const price = priceOf(provider, model, total(usage), at)
  if (!price) return null
  const { input, output, cached = 0, written = 0 } = usage
  return (input * price.input + cached * price.cached + written * price.written + output * price.output) / 1_000_000
}

/** Adds up what the requests of one step cost. */
export class Meter {
  spent = 0

  constructor(
    private readonly provider: Provider,
    private readonly model: string,
    private readonly onUsed: (used: Used) => void
  ) {}

  /** `said` is the cost when the provider names it, which is better than the estimate. */
  add(usage: Usage, said?: number): void {
    const cost = said ?? costUsd(this.provider, this.model, usage)
    this.spent += cost ?? 0
    this.onUsed({ costUsd: cost, inputTokens: total(usage), outputTokens: usage.output })
  }

  /** Corrects the sum when the program that did the work knows it better. */
  settle(cost: number): void {
    this.onUsed({ costUsd: cost - this.spent, inputTokens: 0, outputTokens: 0 })
    this.spent = cost
  }
}

/** A cautious guess: other scripts than Latin can need a token for every character. */
export function guessTokens(text: string): number {
  const plain = text.replace(/[^\u0000-\u007f]/g, '').length
  return Math.ceil(plain / 3 + (text.length - plain))
}

/** The most tokens an answer may have, so that a step cannot cost more than its limit. */
export function maxOutput(
  request: {
    provider: Provider
    model: string
    /** Tokens to read, and how many of them the provider has just seen. */
    input: number
    cached?: number
    maxCostUsd: number
    spent?: number
    modelMax: number
  },
  at = new Date()
): { tokens: number; byCost: boolean } {
  const { provider, model, input, cached = 0, maxCostUsd, spent = 0, modelMax } = request
  const price = priceOf(provider, model, input, at)
  if (!price) return { tokens: modelMax, byCost: false }
  const left = (maxCostUsd - spent) * 1_000_000 - (input - cached) * price.input - cached * price.cached
  const tokens = Math.floor(left / price.output)
  if (tokens < 500) throw spent ? overLimit(maxCostUsd) : new StepError(`This step can cost more than its limit of $${maxCostUsd}. Raise the limit or read fewer files.`)
  return tokens < modelMax ? { tokens, byCost: true } : { tokens: modelMax, byCost: false }
}

export const overLimit = (maxCostUsd: number): StepError =>
  new StepError(`This step reached its limit of $${maxCostUsd} before it was done. Raise the limit, or give it less to do.`)

/** Explains an answer that stopped halfway because it reached the most tokens allowed. */
export const cutOff = (byCost: boolean, maxCostUsd: number): StepError =>
  new StepError(
    byCost
      ? `The answer was cut off at this step's limit of $${maxCostUsd}. Raise the limit or ask for a shorter file.`
      : 'The answer was longer than this model can write in one go. Ask for a shorter file, or split the step in two.'
  )
