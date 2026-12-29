import { createSign, generateKeyPairSync } from 'node:crypto'
import { createServer, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { setTimeout as sleep } from 'node:timers/promises'
import { zstdDecompressSync } from 'node:zlib'

/** How the fake server answers one request for a message. */
export interface Reply {
  text?: string
  /** Tools the fake model wants to use. A text instead of an object is for tools that take plain text, such as patches. */
  tools?: { name: string; input: object | string }[]
  /** Adds one of the notes that models leave for themselves. */
  thinks?: boolean
  /** Milliseconds between the pieces of the answer. */
  delay?: number
  /** Anything but 200 sends an error instead of an answer. */
  status?: number
  message?: string
  stop?: string
  /** Cuts the connection after this many pieces. */
  breakAfter?: number
  usage?: Record<string, number>
  /** The whole answer for an error, for providers that write it in their own way. */
  raw?: object
  /** More details for an error. */
  error?: object
}

export interface FakeRequest {
  method: string
  path: string
  body: any
  /** Only fake keys are kept, so a real one can never end up in test output. */
  key: string
}

/** A local server that speaks the formats of Claude and OpenAI, plus the model lists of Claude, OpenAI, DeepSeek and Ollama. */
export async function fakeProvider(answer: (body: any, count: number) => Reply | Promise<Reply> = () => ({})) {
  const requests: FakeRequest[] = []
  const state = { answer, signedOut: false }
  const renewed = new Set<string>()
  let count = 0

  const json = (res: ServerResponse, status: number, data: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(data))
  }

  const server = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const sent = Buffer.concat(chunks)
    // Codex packs its requests when it uses a ChatGPT plan.
    const raw = (req.headers['content-encoding'] === 'zstd' ? zstdDecompressSync(sent) : sent).toString('utf8')
    const body = raw.startsWith('{') ? JSON.parse(raw) : raw || undefined
    const path = req.url!.split('?')[0]!
    const key = String(req.headers['x-api-key'] ?? req.headers.authorization ?? '').replace(/^Bearer /, '')
    requests.push({ method: req.method!, path, body, key: key.startsWith('fake-') || key === 'none' ? key : key && '(hidden)' })

    if (path === '/oauth/authorize') {
      // As if the person signed in at once. The page then sends their browser back to Codex.
      const ask = new URL(req.url!, 'http://x').searchParams
      const back = `${ask.get('redirect_uri')}?${new URLSearchParams({ code: 'fake-code', state: ask.get('state') ?? '' })}`
      return void res.writeHead(302, { location: back }).end()
    }
    if (path.startsWith('/grok-login/')) {
      const issuer = `http://${req.headers.host}/grok-login`
      if (path.endsWith('/openid-configuration')) {
        // Grok Build only starts a browser for http, so no page ever opens during a test.
        return json(res, 200, { issuer, authorization_endpoint: `${issuer.replace('http', 'test')}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` })
      }
      if (path.endsWith('/jwks')) return json(res, 200, { keys: [{ ...LOGIN_KEYS.publicKey.export({ format: 'jwk' }), kid: 'k', alg: 'RS256', use: 'sig' }] })
      const form = new URLSearchParams(String(body))
      if (state.signedOut) return json(res, 400, { error: 'invalid_grant' })
      return json(res, 200, fakeGrokSignIn(issuer, form.get('code')?.replace(/^fake-/, '')))
    }
    if (state.signedOut && /^\/(oauth|chatgpt|openai|grok)\//.test(path)) return json(res, 401, { error: { code: 'refresh_token_invalidated', message: 'signed out' } })
    if (path === '/oauth/token') {
      const old = body.refresh_token
      // Every sign-in can be renewed once, and only into a new one.
      if (old && renewed.has(old)) return json(res, 401, { error: { code: 'refresh_token_reused', message: 'already used' } })
      renewed.add(old)
      return json(res, 200, fakeSignIn({ account: old && 'fake-account' }).tokens)
    }
    if (path === '/oauth/revoke') return json(res, 200, {})
    const list = LISTS[path]
    if (key === 'fake-bad' && path.startsWith('/grok/')) return json(res, 400, WRONG_GROK_KEY)
    if (list) return json(res, key === 'fake-bad' ? 401 : 200, key === 'fake-bad' ? { error: { message: 'bad key' } } : list(body))
    // Grok Build looks up what its key may do, and lets a model find a title for its session. Neither is about the step.
    if (path === '/grok/api-key') return json(res, 200, {})
    const openai = path === '/openai/responses' || path === '/grok/responses'
    if (openai && isTitle(body)) return answerOpenai(res, body, { text: 'A title' }, 0)
    // Codex first tries a WebSocket. This answer makes it use normal requests.
    if (openai && req.method === 'GET') return json(res, 426, {})
    if (!openai && !path.endsWith('/v1/messages')) return json(res, 404, {})

    const reply = await state.answer(body, ++count)
    if (reply.status && reply.status !== 200) {
      return json(res, reply.status, reply.raw ?? { type: 'error', error: { type: 'fake_error', message: reply.message ?? 'fake error', ...reply.error } })
    }
    if (openai) return answerOpenai(res, body, reply, count)
    const usage = { input_tokens: 1000, output_tokens: 200, ...reply.usage }
    const message = { id: `msg_${count}`, type: 'message', role: 'assistant', model: body.model, stop_sequence: null }
    const tools = (reply.tools ?? []).map((t, i) => ({ type: 'tool_use', id: `toolu_${count}_${i}`, ...t }))
    const text = reply.text ?? (tools.length ? '' : 'Hello from the fake model.')
    const stop_reason = reply.stop ?? (tools.length ? 'tool_use' : 'end_turn')
    if (!body.stream) return json(res, 200, { ...message, content: [{ type: 'text', text }, ...tools], stop_reason, usage })

    res.writeHead(200, { 'content-type': 'text/event-stream' })
    const send = (type: string, data: object): void => void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`)
    send('message_start', { message: { ...message, content: [], stop_reason: null, usage: { ...usage, output_tokens: 1 } } })
    let index = 0
    if (reply.thinks) {
      send('content_block_start', { index, content_block: { type: 'thinking', thinking: '', signature: '' } })
      send('content_block_delta', { index, delta: { type: 'signature_delta', signature: `note-${count}` } })
      send('content_block_stop', { index: index++ })
    }
    if (text) send('content_block_start', { index, content_block: { type: 'text', text: '' } })
    const parts = text.match(/[\s\S]{1,12}/g) ?? []
    for (const [i, part] of parts.entries()) {
      if (i === reply.breakAfter) return res.destroy()
      send('content_block_delta', { index, delta: { type: 'text_delta', text: part } })
      if (reply.delay) await sleep(reply.delay)
      if (res.destroyed) return
    }
    if (text) send('content_block_stop', { index: index++ })
    for (const { input, ...tool } of tools) {
      send('content_block_start', { index, content_block: { ...tool, input: {} } })
      send('content_block_delta', { index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(input) } })
      send('content_block_stop', { index: index++ })
    }
    send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: usage.output_tokens } })
    send('message_stop', {})
    res.end()
  })

  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    /** The bodies of all requests for a message, oldest first. */
    get messages(): any[] {
      return requests.filter((r) => r.path.endsWith('/v1/messages') || (r.path.endsWith('/responses') && !isTitle(r.body))).map((r) => r.body)
    },
    /** With true, the sign-in with a ChatGPT plan was taken back. */
    set signedOut(is: boolean) {
      state.signedOut = is
    },
    set answer(next: (body: any, count: number) => Reply | Promise<Reply>) {
      state.answer = next
      count = 0
    },
    async close() {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  }
}
export type FakeProvider = Awaited<ReturnType<typeof fakeProvider>>

const isTitle = (body: any): boolean => body?.tools?.length === 1 && body.tools[0].name === 'session_title'

let signIns = 0
const LOGIN_KEYS = generateKeyPairSync('rsa', { modulusLength: 2048 })
function fakeGrokSignIn(iss: string, nonce?: string): object {
  const now = Math.floor(Date.now() / 1000)
  const claims = { iss, aud: 'fake-client', sub: 'fake-user', email: 'fake@example.com', nonce, iat: now, exp: now + 3600 }
  const text = [{ alg: 'RS256', typ: 'JWT', kid: 'k' }, claims].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.')
  const id_token = `${text}.${createSign('RSA-SHA256').update(text).sign(LOGIN_KEYS.privateKey, 'base64url')}`
  return { id_token, access_token: `fake-access-${++signIns}`, refresh_token: `fake-refresh-${signIns}`, expires_in: 3600, token_type: 'Bearer' }
}
/** What Codex keeps after a sign-in with a ChatGPT plan, with nothing real in it. With an account, it can be renewed, but not looked up over http. */
export function fakeSignIn({ days = 1, account }: { days?: number; account?: string } = {}) {
  const token = (claims: object): string => [{ alg: 'none', typ: 'JWT' }, claims].map((x) => Buffer.from(JSON.stringify(x)).toString('base64url')).join('.') + '.c2ln'
  const exp = Math.floor(Date.now() / 1000) + days * 86_400
  const who = { 'https://api.openai.com/auth': { chatgpt_plan_type: 'plus', chatgpt_user_id: 'fake-user', chatgpt_account_id: account }, 'https://api.openai.com/profile': { email: 'fake@example.com' } }
  return {
    auth_mode: 'chatgpt', OPENAI_API_KEY: null, last_refresh: new Date().toISOString(),
    tokens: { id_token: token({ ...who, email: 'fake@example.com', exp }), access_token: token({ ...who, exp }), refresh_token: `fake-refresh-${++signIns}`, account_id: account }
  }
}

/** Answers in the format of OpenAI's Responses API. */
async function answerOpenai(res: ServerResponse, body: any, reply: Reply, count: number): Promise<void> {
  const refused = reply.stop === 'refusal'
  const text = reply.text ?? (reply.tools || refused ? '' : 'Hello from the fake model.')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  let sequence_number = 0
  const send = (type: string, data: object): void => void res.write(`event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: sequence_number++, ...data })}\n\n`)
  const output = [
    ...(reply.thinks ? [{ type: 'reasoning', id: `rs_${count}`, summary: [], encrypted_content: `note-${count}` }] : []),
    ...(text || refused
      ? [{
          type: 'message', id: `msg_${count}`, role: 'assistant', status: 'completed', phase: reply.tools ? 'commentary' : 'final_answer',
          content: [refused ? { type: 'refusal', refusal: 'I cannot' } : { type: 'output_text', text, annotations: [] }]
        }]
      : []),
    ...(reply.tools ?? []).map(({ name, input }, i) => {
      const call = { call_id: `call_${count}_${i}`, name, status: 'completed' }
      return typeof input === 'string' ? { type: 'custom_tool_call', id: `ctc_${count}_${i}`, ...call, input } : { type: 'function_call', id: `fc_${count}_${i}`, ...call, arguments: JSON.stringify(input) }
    })
  ]
  const common = { object: 'response', created_at: 1, model: body.model }
  send('response.created', { response: { id: `resp_${count}`, ...common, status: 'in_progress', output: [] } })
  if (text) send('response.output_item.added', { output_index: 0, item: { ...output.find((item) => item.type === 'message'), status: 'in_progress', content: [] } })
  for (const [i, delta] of (text.match(/[\s\S]{1,12}/g) ?? []).entries()) {
    if (i === reply.breakAfter) return void res.destroy()
    send('response.output_text.delta', { item_id: `msg_${count}`, output_index: 0, content_index: 0, delta })
    if (reply.delay) await sleep(reply.delay)
    if (res.destroyed) return
  }
  output.forEach((item, output_index) => send('response.output_item.done', { output_index, item }))
  const cut = reply.stop === 'max_output_tokens' || reply.stop === 'content_filter'
  const status = reply.stop === 'failed' ? 'failed' : cut ? 'incomplete' : 'completed'
  const { cost_in_usd_ticks, ...details } = reply.usage ?? {}
  const usage = { cost_in_usd_ticks, input_tokens: 1000, output_tokens: 200, total_tokens: 1200, input_tokens_details: { cached_tokens: 0, cache_write_tokens: 0, ...details }, output_tokens_details: { reasoning_tokens: 0 } }
  send(`response.${status}`, {
    response: { id: `resp_${count}`, ...common, status, output, usage, error: reply.error ?? null, incomplete_details: cut ? { reason: reply.stop } : null }
  })
  res.end()
}

export const WRONG_GROK_KEY = { code: 'invalid-argument', error: 'Incorrect API key provided. You can obtain an API key from https://console.x.ai.' }
const GROK = [
  { id: 'grok-4.3', created: 1, output_modalities: ['text'], capabilities: { reasoning_effort: ['none', 'low', 'medium'], default_reasoning_effort: 'low' } },
  { id: 'grok-4.7', created: 3, output_modalities: ['text'], capabilities: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'], default_reasoning_effort: 'high' } },
  { id: 'grok-4.6', created: 2, output_modalities: ['text'] },
  { id: 'grok-4.20-multi-agent-0309', created: 2, output_modalities: ['text'] },
  { id: 'grok-imagine-image', created: 4, output_modalities: ['image'] }
]
const yes = { supported: true }
const no = { supported: false }

const LISTS: Record<string, (body: any) => unknown> = {
  // Claude
  '/v1/models': () => ({
    has_more: false,
    data: [
      {
        type: 'model', id: 'claude-opus-5-6', display_name: 'Claude Opus 5.6', max_tokens: 128000,
        capabilities: { effort: { ...yes, low: yes, medium: yes, high: yes, xhigh: yes, max: yes }, thinking: { ...yes, types: { adaptive: yes, enabled: no } } }
      },
      {
        type: 'model', id: 'claude-haiku-4-5', display_name: 'Claude Haiku 4.5', max_tokens: 64000,
        capabilities: { effort: { ...no, low: no, medium: no, high: no, xhigh: null, max: no }, thinking: { ...yes, types: { adaptive: no, enabled: yes } } }
      }
    ]
  }),
  // OpenAI only has ids, and many of them are not for text.
  '/openai/models': () => ({
    object: 'list',
    data: ['gpt-6.2-sol', 'gpt-5.5', 'gpt-5.5-2026-04-23', 'gpt-image-2', 'gpt-6-luna', 'whisper-1', 'gpt-7-nova', 'gpt-4o'].map((id) => ({ id, object: 'model' }))
  }),
  // Grok, as shown in its documentation. Its program asks for the shorter list.
  '/grok/language-models': () => ({ models: GROK }),
  '/grok/models': () => ({ object: 'list', data: GROK.map((m) => ({ capabilities: { reasoning_effort: ['low', 'high'], default_reasoning_effort: 'high' }, ...m, object: 'model', owned_by: 'xai', api_backend: 'responses' })) }),
  // Alibaba lists only ids, also those of other companies.
  '/qwen/compatible-mode/v1/models': () => ({ object: 'list', data: ['qwen3.7-plus', 'qwen4-max', 'qwen3-vl-plus', 'deepseek-v4-pro', 'qwen5-plus'].map((id) => ({ id, object: 'model' })) }),
  // What Codex asks ChatGPT about the account of a person
  '/chatgpt/api/codex/usage': () => ({ plan_type: 'plus', rate_limit: null }),
  '/chatgpt/api/codex/accounts/check': () => ({
    accounts: [{ id: 'fake-account', plan_type: 'plus', workspace_backend_origin: 'NO_CONSTRAINT', account_routing_override: 'NO_CONSTRAINT' }]
  }),
  // DeepSeek, as shown in its documentation
  '/models': () => ({
    object: 'list',
    data: [
      { id: 'deepseek-flash', object: 'model', name: 'DeepSeek-V4.1-Flash', max_output_tokens: 393216, effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } },
      { id: 'deepseek-v4-pro', object: 'model', name: 'DeepSeek-V4-Pro', max_output_tokens: 393216, effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } }
    ]
  }),
  // Ollama, as shown in its documentation
  '/api/tags': () => ({ models: ['gpt-oss:20b', 'qwen3', 'llama3', 'nomic-embed-text'].map((name) => ({ name, model: name })) }),
  '/api/show': ({ model }) =>
    ({
      'gpt-oss:20b': { capabilities: ['completion', 'tools', 'thinking'], thinking: { values: ['low', 'medium', 'high'], default: 'medium' } },
      qwen3: { capabilities: ['completion', 'tools', 'thinking'], thinking: { values: [false, true], default: true } },
      llama3: { capabilities: ['completion'] },
      'nomic-embed-text': { capabilities: ['embedding'] }
    })[model as string]
}
