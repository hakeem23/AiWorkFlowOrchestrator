import { z } from 'zod'

export const Provider = z.enum(['claude', 'openai', 'grok', 'deepseek', 'qwen', 'local'])
export type Provider = z.infer<typeof Provider>

/** How a connection signs in: a plan through the program of its provider, an API key, or only a server address. */
export const SignIn = z.enum(['plan', 'key', 'url'])
export type SignIn = z.infer<typeof SignIn>

export const PROVIDERS: Record<Provider, { name: string; signIn: { id: SignIn; label: string; connection: string }[] }> = {
  claude: {
    name: 'Claude',
    signIn: [
      { id: 'plan', label: 'My Claude plan, through Claude Code', connection: 'Claude Code' },
      { id: 'key', label: 'API key', connection: 'Claude API' }
    ]
  },
  openai: {
    name: 'OpenAI',
    signIn: [
      { id: 'key', label: 'API key', connection: 'OpenAI' },
      { id: 'plan', label: 'My ChatGPT plan, through Codex', connection: 'Codex' }
    ]
  },
  grok: {
    name: 'Grok',
    signIn: [
      { id: 'key', label: 'API key', connection: 'Grok API' },
      { id: 'plan', label: 'My Grok or X plan, through Grok Build', connection: 'Grok Build' }
    ]
  },
  deepseek: { name: 'DeepSeek', signIn: [{ id: 'key', label: 'API key', connection: 'DeepSeek' }] },
  qwen: { name: 'Qwen', signIn: [{ id: 'key', label: 'API key', connection: 'Qwen' }] },
  local: { name: 'Local model (Ollama)', signIn: [{ id: 'url', label: 'Server address', connection: 'Ollama' }] }
}

/** Where Alibaba runs its models. A key only works in the region it was made in. */
export const QWEN_REGIONS = [
  { address: 'https://dashscope-intl.aliyuncs.com', name: 'Singapore' },
  { address: 'https://dashscope-us.aliyuncs.com', name: 'US (Virginia)' },
  { address: 'https://dashscope.aliyuncs.com', name: 'China (Beijing)' }
]
/** Never any other address, because the key of the person is sent there. */
export const qwenRegion = (address: string | undefined): (typeof QWEN_REGIONS)[number] =>
  QWEN_REGIONS.find((r) => r.address === address) ?? QWEN_REGIONS[0]!

/** How the steps on a connection are paid for. */
export const Billing = z.enum(['plan', 'usage', 'free'])
export type Billing = z.infer<typeof Billing>

export const DEFAULT_ADDRESS = 'http://localhost:11434'

export const Model = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  /** From least to most effort. Empty when the model has no such setting. */
  efforts: z.array(z.string()),
  defaultEffort: z.string().optional(),
  maxOutput: z.number().optional(),
  /** Claude API models that think as much as they need, and must be asked to. */
  adaptive: z.boolean().optional(),
  /** False when the model cannot use tools. Missing when nobody asked yet. */
  tools: z.boolean().optional()
})
export type Model = z.infer<typeof Model>

export const Connection = z.object({
  id: z.string().min(1),
  name: z.string().min(1).max(120),
  provider: Provider,
  signIn: SignIn,
  address: z.string().optional(),
  /** What the sign-in is, in words, such as "Claude Pro plan". Never an email or a key. */
  account: z.string().optional(),
  billing: Billing.optional(),
  models: z.array(Model)
})
export type Connection = z.infer<typeof Connection>

/** `ready` is true once the sign-in worked and the models are known. */
export type ConnectionView = Connection & { ready: boolean }

/** True when the person signs in on a page that this app opens in their browser. */
export const signsInOnPage = (c: Pick<Connection, 'provider' | 'signIn'>): boolean => (c.provider === 'openai' || c.provider === 'grok') && c.signIn === 'plan'

/** Checks a server address and returns it without a trailing slash. */
export function cleanAddress(text: string): string {
  let url: URL
  try {
    url = new URL(text.trim())
  } catch {
    throw new Error('Enter a full address, such as http://localhost:11434.')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The address must start with http:// or https://.')
  if (url.username || url.password) throw new Error('Remove the user name and password from the address.')
  return (url.origin + url.pathname).replace(/\/+$/, '')
}

export function isThisComputer(address: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(address).hostname)
  } catch {
    return false
  }
}

/** The model and effort a new step starts with. */
export function firstPick(connections: ConnectionView[]): { connection: string | null; model: string | null; effort: string | null } {
  const connection = connections.find((c) => c.ready)
  const model = connection?.models[0]
  return { connection: connection?.id ?? null, model: model?.id ?? null, effort: model ? startEffort(model) : null }
}

export function startEffort(model: Model): string | null {
  if (!model.efforts.length) return null
  if (model.defaultEffort && model.efforts.includes(model.defaultEffort)) return model.defaultEffort
  return model.efforts.includes('medium') ? 'medium' : model.efforts[Math.floor(model.efforts.length / 2)]!
}
