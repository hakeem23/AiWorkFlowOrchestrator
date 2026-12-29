import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'

export interface FakeTool {
  name: string
  title?: string
  description?: string
  inputSchema?: object
  outputSchema?: object
  annotations?: { readOnlyHint?: boolean }
}

type Answer = string | { isError: true; text: string } | { data: object } | { error: string; code?: number } | { status: number } | 'break'

/**
 * An MCP service with a sign-in page of its own, much like the one of Jira. Everything stays in memory.
 * `known` is the address that the app thinks it talks to, when a test sends its requests here.
 */
export async function fakeService(signIn: 'browser' | 'none' | { header: string; value: string } = 'none', known = '') {
  const state = {
    tools: TOOLS,
    /** What the fake person does on the sign-in page. */
    person: 'agrees' as 'agrees' | 'refuses' | 'nothing',
    answer: (_tool: string, _input: any): Answer | Promise<Answer> => 'ok',
    calls: [] as { tool: string; input: any }[],
    sessions: new Set<string>(),
    access: new Set<string>(),
    refresh: new Set<string>(),
    renewals: 0,
    registered: 0,
    /** What it answers to the question which version it knows. Older servers do not know the question. */
    versions: 404,
    scope: ''
  }
  const codes = new Map<string, string>()
  const body = async (req: IncomingMessage): Promise<string> => {
    let text = ''
    for await (const part of req) text += part
    return text
  }
  const tokens = () => {
    const pair = { access_token: `fake-access-${randomBytes(6).toString('hex')}`, refresh_token: `fake-refresh-${randomBytes(6).toString('hex')}` }
    state.access.add(pair.access_token)
    state.refresh.add(pair.refresh_token)
    return { ...pair, token_type: 'Bearer', expires_in: 3600 }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, base())
    const json = (status: number, data: unknown, headers = {}): void =>
      void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data))

    if (signIn === 'browser') {
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
        return json(200, { resource: known || `${base()}/mcp`, authorization_servers: [open()], scopes_supported: ['read', 'write', 'delete', 'offline_access'] })
      }
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) {
        return json(200, {
          issuer: open(), authorization_endpoint: `${open()}/authorize`, token_endpoint: `${open()}/token`, registration_endpoint: `${open()}/register`,
          response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
          code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none']
        })
      }
      if (url.pathname === '/register') {
        state.registered++
        return json(201, { ...JSON.parse(await body(req)), client_id: `client-${state.registered}` })
      }
      if (url.pathname === '/authorize') {
        state.scope = url.searchParams.get('scope') ?? ''
        const back = new URL(url.searchParams.get('redirect_uri')!)
        back.searchParams.set('state', url.searchParams.get('state')!)
        if (state.person === 'refuses') back.searchParams.set('error', 'access_denied')
        else {
          const code = randomBytes(8).toString('hex')
          codes.set(code, url.searchParams.get('code_challenge')!)
          back.searchParams.set('code', code)
        }
        return void res.writeHead(302, { location: back.href }).end()
      }
      if (url.pathname === '/token') {
        const form = new URLSearchParams(await body(req))
        if (form.get('grant_type') === 'refresh_token') {
          await new Promise((done) => setTimeout(done, 50))
          // Each renewal token works once, like at Atlassian.
          if (!state.refresh.delete(form.get('refresh_token')!)) return json(400, { error: 'invalid_grant' })
          state.renewals++
          return json(200, tokens())
        }
        const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
        if (!codes.has(form.get('code')!) || codes.get(form.get('code')!) !== challenge) return json(400, { error: 'invalid_grant' })
        return json(200, tokens())
      }
    }
    if (!url.pathname.endsWith('/mcp')) return json(404, {})
    if (signIn === 'browser' && !state.access.has(String(req.headers.authorization).replace('Bearer ', ''))) {
      return json(401, { error: 'invalid_token' }, { 'www-authenticate': `Bearer resource_metadata="${open()}/.well-known/oauth-protected-resource${known ? new URL(known).pathname : '/mcp'}"` })
    }
    if (typeof signIn === 'object' && req.headers[signIn.header.toLowerCase()] !== signIn.value) return json(401, {})
    const session = String(req.headers['mcp-session-id'] ?? '')
    if (req.method === 'DELETE') return void (state.sessions.delete(session), res.writeHead(200).end())
    if (req.method !== 'POST') return void res.writeHead(405).end()
    const message = JSON.parse(await body(req))
    if (message.method === 'server/discover' && state.versions !== 404) return json(state.versions, {})
    const reply = (result: unknown, headers = {}): void => json(200, { jsonrpc: '2.0', id: message.id, result }, headers)
    if (message.method === 'initialize') {
      const id = randomBytes(8).toString('hex')
      state.sessions.add(id)
      return reply({ protocolVersion: message.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' } }, { 'mcp-session-id': id })
    }
    if (!state.sessions.has(session)) return json(404, { jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'Session not found' } })
    if (message.id === undefined) return void res.writeHead(202).end()
    if (message.method === 'tools/list') return reply({ tools: state.tools.map((t) => ({ inputSchema: { type: 'object' }, ...t })) })
    if (message.method !== 'tools/call') return json(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Unknown' } })
    const { name, arguments: input } = message.params
    state.calls.push({ tool: name, input })
    const answer = await state.answer(name, input)
    if (answer === 'break') return void res.destroy()
    if (typeof answer === 'string') return reply({ content: [{ type: 'text', text: answer }] })
    if ('status' in answer) return json(answer.status, {})
    if ('error' in answer) return json(200, { jsonrpc: '2.0', id: message.id, error: { code: answer.code ?? -32602, message: answer.error } })
    if ('data' in answer) return reply({ content: [], structuredContent: answer.data })
    reply({ content: [{ type: 'text', text: answer.text }], isError: true })
  })
  const base = (): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const open = (): string => (known ? new URL(known).origin : base())
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return Object.assign(state, {
    address: `${base()}/mcp`,
    base: base(),
    /** Stands in for the browser: opens the page, and follows it back to the app. */
    async browse(page: string) {
      if (state.person !== 'nothing') await fetch(page.replace(open(), base()))
    },
    async close() {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })
}
export type FakeService = Awaited<ReturnType<typeof fakeService>>

export const TOOLS: FakeTool[] = [
  { name: 'getTicket', title: 'Get ticket', description: 'Reads one ticket.', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { ticketKey: { type: 'string' } }, required: ['ticketKey'] } },
  { name: 'addComment', description: 'Adds a comment to a ticket.', inputSchema: { type: 'object', properties: { ticketKey: { type: 'string' }, text: { type: 'string', title: 'Comment' } } } },
  { name: 'deleteTicket', description: 'Deletes a ticket.', annotations: { readOnlyHint: false } }
]
