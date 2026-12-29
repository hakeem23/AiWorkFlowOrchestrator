import { createHash, randomBytes } from 'node:crypto'
import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import TOOLS from './gmail-tools.json' with { type: 'json' }

export interface Email {
  id: string
  threadId: string
  /** Such as "Dana <dana@example.com>". */
  sender: string
  to: string[]
  cc?: string[]
  subject: string
  /** When it arrived, as an ISO date. */
  date: string
  /** What the email itself gives as its time, when that is something else. */
  written?: string
  text: string
  labelIds: string[]
  attachments?: string[]
}

const NEWEST = '2026-07-28'

/**
 * Google's own server for Gmail, as far as this app uses it: the same tools, the sign-in with an own client, no sessions, the newest
 * protocol, and Google's question before an email goes to someone else. Everything stays in memory.
 * `known` is the address that the app thinks it talks to, when a test sends its requests here.
 */
export async function fakeGmail(known = '') {
  const state = {
    tools: TOOLS as { name: string }[],
    me: 'me@example.com',
    client: { id: 'made-up.apps.googleusercontent.com', secret: 'made-up-secret' },
    /** What the fake person does on the sign-in page. */
    person: 'agrees' as 'agrees' | 'refuses' | 'nothing',
    emails: [] as Email[],
    drafts: [] as (Record<string, any> & { id: string })[],
    /** Every email that left the mailbox. */
    sent: [] as Record<string, any>[],
    calls: [] as { tool: string; input: any }[],
    /** Answers to Google's own question. */
    answers: [] as string[],
    /** Whether Google asks before an email goes to someone else. */
    asks: true,
    /** What a search does with a time in seconds: takes it, finds nothing, or leaves it out. Google only describes the first, and only for its API. */
    seconds: 'known' as 'known' | 'unknown' | 'ignored',
    /** Set to make every tool fail like this. */
    refuses: null as null | { status: number; message: string },
    access: new Set<string>(),
    refresh: new Set<string>(),
    renewals: 0,
    page: null as URLSearchParams | null
  }
  const codes = new Map<string, URLSearchParams>()
  const questions = new Map<string, string>()

  const body = async (req: IncomingMessage): Promise<string> => {
    let text = ''
    for await (const part of req) text += part
    return text
  }
  const newAccess = () => {
    const access_token = `fake-access-${randomBytes(6).toString('hex')}`
    state.access.add(access_token)
    return { access_token, token_type: 'Bearer', expires_in: 3599, scope: state.page?.get('scope') }
  }

  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, base())
    const json = (status: number, data: unknown, headers = {}): void =>
      void res.writeHead(status, { 'content-type': 'application/json', ...headers }).end(JSON.stringify(data))

    if (url.pathname === '/.well-known/oauth-protected-resource/mcp/v1') {
      return json(200, { resource: known || `${base()}/mcp/v1`, authorization_servers: [`${open()}/`], scopes_supported: ['https://mail.google.com/'] })
    }
    if (url.pathname === '/.well-known/openid-configuration') {
      return json(200, {
        issuer: open(), authorization_endpoint: `${open()}/o/oauth2/v2/auth`, token_endpoint: `${open()}/token`, jwks_uri: `${open()}/certs`,
        response_types_supported: ['code', 'token'], subject_types_supported: ['public'], id_token_signing_alg_values_supported: ['RS256'],
        token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic'], code_challenge_methods_supported: ['plain', 'S256'],
        grant_types_supported: ['authorization_code', 'refresh_token'], authorization_response_iss_parameter_supported: true
      })
    }
    if (url.pathname === '/o/oauth2/v2/auth') {
      const asked = (state.page = url.searchParams)
      const redirect = asked.get('redirect_uri') ?? ''
      if (asked.get('client_id') !== state.client.id || !/^http:\/\/127\.0\.0\.1:\d+$/.test(redirect)) return void res.writeHead(400).end('Error 401: invalid_client')
      const back = new URL(redirect)
      back.searchParams.set('state', asked.get('state')!)
      back.searchParams.set('iss', open())
      if (state.person === 'refuses') back.searchParams.set('error', 'access_denied')
      else {
        const code = randomBytes(8).toString('hex')
        codes.set(code, asked)
        back.searchParams.set('code', code)
        back.searchParams.set('scope', asked.get('scope')!)
      }
      return void res.writeHead(302, { location: back.href }).end()
    }
    if (url.pathname === '/token') {
      const form = new URLSearchParams(await body(req))
      if (form.get('client_id') !== state.client.id || form.get('client_secret') !== state.client.secret) {
        return json(401, { error: 'invalid_client', error_description: 'The provided client secret is invalid.' })
      }
      if (form.get('grant_type') === 'refresh_token') {
        // Google keeps the same renewal token, and does not send it again.
        if (!state.refresh.has(form.get('refresh_token')!)) return json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })
        state.renewals++
        return json(200, newAccess())
      }
      const asked = codes.get(form.get('code')!)
      const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url')
      if (!codes.delete(form.get('code')!) || asked!.get('code_challenge') !== challenge || asked!.get('redirect_uri') !== form.get('redirect_uri')) {
        return json(400, { error: 'invalid_grant' })
      }
      const refresh_token = `fake-refresh-${randomBytes(6).toString('hex')}`
      state.refresh.add(refresh_token)
      return json(200, { ...newAccess(), refresh_token })
    }
    if (url.pathname !== '/mcp/v1') return json(404, {})
    if (req.method !== 'POST') return void res.writeHead(405).end()

    const { id, method, params = {} } = JSON.parse(await body(req))
    const modern = req.headers['mcp-protocol-version'] === NEWEST
    const reply = (result: object): void => json(200, { jsonrpc: '2.0', id, result: { ...(modern ? { resultType: 'complete' } : {}), ...result } })
    const about = { capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'gmailmcp', version: 'ESF' } }
    if (method === 'server/discover') return reply({ ttlMs: 0, cacheScope: 'public', supportedVersions: [NEWEST], ...about })
    if (method === 'initialize') return reply({ protocolVersion: params.protocolVersion, ...about })
    if (id === undefined) return void res.writeHead(202).end()
    // Google shows its tools to anyone.
    if (method === 'tools/list') return reply({ ttlMs: 0, cacheScope: 'public', tools: state.tools })
    if (method !== 'tools/call') return json(200, { jsonrpc: '2.0', id, error: { code: -32601, message: 'Unknown' } })
    if (!state.access.has(String(req.headers.authorization).replace('Bearer ', ''))) {
      return json(401, {}, { 'www-authenticate': `Bearer resource_metadata="${open()}/.well-known/oauth-protected-resource/mcp/v1"` })
    }
    if (state.refuses) return json(state.refuses.status, { jsonrpc: '2.0', id, error: { code: -32000, message: state.refuses.message } })

    const { name, arguments: input = {}, inputResponses, requestState } = params
    state.calls.push({ tool: name, input })
    const answer = (data: object): void => reply({ content: [{ type: 'text', text: JSON.stringify(data) }], structuredContent: data })
    const failed = (text: string): void => reply({ content: [{ type: 'text', text }], isError: true })
    const others = [input.to, input.cc, input.bcc].flat().filter((to) => to && to !== state.me)
    if (state.asks && ['send_message', 'forward'].includes(name) && others.length) {
      const same = JSON.stringify([name, input])
      if (!inputResponses) {
        if (!modern || !params._meta?.['io.modelcontextprotocol/clientCapabilities']?.elicitation) return failed('This client cannot show the confirmation that Gmail needs.')
        const token = randomBytes(8).toString('hex')
        questions.set(token, same)
        return reply({ resultType: 'input_required', inputRequests: { approval_choice: question(name, others) }, requestState: token })
      }
      if (questions.get(requestState) !== same) return failed('Invalid confirmation.')
      questions.delete(requestState)
      const { action, content } = inputResponses.approval_choice
      const choice = action === 'accept' ? content.approval_choice : 'DENY_ONCE'
      state.answers.push(choice)
      if (choice === 'DENY_ONCE') return failed('Action canceled. The user declined the confirmation request.')
    }
    try {
      answer(work(name, input))
    } catch (error) {
      failed((error as Error).message)
    }
  })

  function work(name: string, input: any): object {
    const email = (id: string): Email => state.emails.find((e) => e.id === id) ?? stop(`Requested entity was not found: ${id}`)
    const thread = (id: string): Email[] => {
      const found = state.emails.filter((e) => e.threadId === id)
      return found.length ? found : stop(`Requested entity was not found: ${id}`)
    }
    const send = (more: object): object => {
      const id = `sent${state.sent.length + 1}`
      const threadId = input.replyToMessageId ? email(input.replyToMessageId).threadId : id
      state.sent.push({ ...input, ...more })
      state.emails.push({ id, threadId, sender: state.me, to: input.to ?? [], subject: input.subject ?? '', text: input.body ?? '', date: new Date().toISOString(), labelIds: ['SENT'] })
      return { id, threadId }
    }
    switch (name) {
      case 'list_labels':
        return { labels: [...SYSTEM.map((l) => ({ labelId: l, name: l, labelType: 'SYSTEM' })), { labelId: 'Label_1', name: 'Invoices', labelType: 'USER' }] }
      case 'search_threads': {
        const query: string = (input.query ?? '').replace(/after:\d{9,}/, (all: string) => ({ known: all, unknown: 'after:9999999999', ignored: '' })[state.seconds])
        const found = state.emails.filter((e) => matches(e, query)).sort((a, b) => Date.parse(b.date) - Date.parse(a.date))
        const ids = [...new Set(found.map((e) => e.threadId))]
        if (!ids.length) return {}
        const from = Number(input.pageToken ?? 0)
        const to = from + Math.min(input.pageSize || 20, 50)
        return {
          threads: ids.slice(from, to).map((id) => ({ id, messageCount: thread(id).length, messages: thread(id).slice(-5).map((e) => shown(e, 'MINIMAL')) })),
          ...(to < ids.length ? { nextPageToken: String(to) } : {})
        }
      }
      case 'get_thread':
        return { id: input.threadId, messages: thread(input.threadId).map((e) => shown(e, input.messageFormat)) }
      case 'get_message':
        return shown(email(input.messageId), input.messageFormat)
      case 'create_draft': {
        const id = `draft${state.drafts.length + 1}`
        state.drafts.push({ ...input, id })
        return { id }
      }
      case 'get_draft': {
        const { id, to, subject, body } = state.drafts.find((d) => d.id === input.draftId) ?? stop('Requested entity was not found.')
        return { id, sender: state.me, toRecipients: to, subject, plaintextBody: body }
      }
      case 'send_message':
        if (!input.draftId && ![input.to, input.cc, input.bcc].flat().filter(Boolean).length) stop('Recipient address required')
        return send(input.draftId ? (state.drafts.find((d) => d.id === input.draftId) ?? stop('No such draft')) : {})
      case 'forward':
        return send({ forwarded: email(input.messageId).id })
      case 'trash_message':
        state.emails = state.emails.filter((e) => e !== email(input.messageId))
        return {}
      case 'update_message_labels': {
        const e = email(input.messageId)
        e.labelIds = [...e.labelIds, ...(input.addLabelIds ?? [])].filter((l) => !input.removeLabelIds?.includes(l))
        return { id: e.id, labelIds: e.labelIds }
      }
    }
    return stop(`The fake does not know ${name}.`)
  }

  const base = (): string => `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  const open = (): string => (known ? new URL(known).origin : base())
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  return Object.assign(state, {
    address: `${base()}/mcp/v1`,
    base: base(),
    /** Stands in for the browser: opens the page, and follows it back to the app. */
    async browse(page: string) {
      if (state.person !== 'nothing') await fetch(page.replace(open(), base()))
    },
    /** Puts an email into the mailbox. */
    receive(email: Partial<Email> & Pick<Email, 'sender' | 'subject' | 'text'>): Email {
      const id = `18c${(state.emails.length + 1).toString(16).padStart(13, '0')}`
      const made = { id, threadId: id, to: [state.me], date: new Date().toISOString(), labelIds: ['INBOX', 'UNREAD'], ...email }
      state.emails.push(made)
      return made
    },
    async close() {
      server.closeAllConnections()
      await new Promise((done) => server.close(done))
    }
  })
}
export type FakeGmail = Awaited<ReturnType<typeof fakeGmail>>

const SYSTEM = ['INBOX', 'SENT', 'UNREAD', 'STARRED', 'IMPORTANT', 'TRASH', 'SPAM']

function stop(message: string): never {
  throw new Error(message)
}

/** Google sends plain addresses, and the names that belong to them in a list of their own. */
function shown(e: Email, format = 'PLAIN_TEXT'): object {
  const { id, threadId, subject, labelIds, text, attachments } = e
  const date = e.written ?? e.date
  const people = [e.sender, ...e.to, ...(e.cc ?? [])].map((one) => /^(.*?)\s*<(.+)>$/.exec(one)?.slice(1) ?? ['', one])
  const plain = (list: string[]): string[] => list.map((one) => /<(.+)>$/.exec(one)?.[1] ?? one)
  const names = people.filter(([name]) => name).map(([displayName, emailAddress]) => ({ displayName, emailAddress }))
  const known = {
    id, threadId, snippet: text.replace(/\s+/g, ' ').slice(0, 120), subject, sender: plain([e.sender])[0], toRecipients: plain(e.to), date, labelIds,
    ...(e.cc ? { ccRecipients: plain(e.cc) } : {}), ...(names.length ? { addressDisplayNames: names } : {}), viewUrl: `https://mail.example/${id}`
  }
  return format === 'MINIMAL' ? known : { ...known, plaintextBody: text, ...(attachments ? { attachments: attachments.map((filename, i) => ({ id: `a${i}`, filename })) } : {}) }
}

/** Google's own question, word for word as its documentation has it. */
const question = (tool: string, to: string[]): object => ({
  method: 'elicitation/create',
  params: {
    mode: 'form',
    message: `**Send email to ${to.join(', ')}?**`,
    requestedSchema: {
      type: 'object',
      required: ['approval_choice'],
      properties: {
        approval_choice: {
          type: 'string',
          title: `Allow this app to use ${tool} for these recipients?`,
          enum: ['ALLOW_ONCE', 'ALLOW_AUDIENCE_ALWAYS', 'ALLOW_TOOL_ALWAYS', 'DENY_ONCE'],
          enumNames: ['Allow once', 'Always allow for these recipients', 'Always allow this tool', "Don't allow"]
        }
      }
    }
  }
})

const DAY = 24 * 60 * 60_000

/** A small part of the search language of Gmail. */
function matches(e: Email, query: string): boolean {
  const time = new Date(e.date).getTime()
  const whole = [e.sender, e.to.join(' '), e.subject, e.text].join(' ').toLowerCase()
  const moment = (value: string): number => (/^\d{9,}$/.test(value) ? Number(value) * 1000 : new Date(value.replaceAll('/', '-')).getTime())
  return [...query.matchAll(/(-?)(?:(\w+):)?("[^"]*"|\S+)/g)].every(([, not, key, raw]) => {
    const value = raw!.replaceAll('"', '').toLowerCase()
    const span = /^(\d+)([dmyh])$/.exec(value)
    const length = span ? Number(span[1]) * { h: DAY / 24, d: DAY, m: 30 * DAY, y: 365 * DAY }[span[2] as 'd'] : 0
    const found = {
      in: () => value === 'anywhere' || e.labelIds.includes(value.toUpperCase()),
      is: () => (value === 'read' ? !e.labelIds.includes('UNREAD') : e.labelIds.includes(value.toUpperCase())),
      label: () => e.labelIds.includes(value.toUpperCase()),
      after: () => time >= moment(value),
      newer: () => time >= moment(value),
      before: () => time < moment(value),
      older: () => time < moment(value),
      newer_than: () => time >= Date.now() - length,
      older_than: () => time < Date.now() - length,
      from: () => (value === 'me' ? e.labelIds.includes('SENT') : e.sender.toLowerCase().includes(value)),
      to: () => value === 'me' || e.to.join(' ').toLowerCase().includes(value),
      subject: () => e.subject.toLowerCase().includes(value),
      category: () => true
    }[key ?? '']
    return (found ? found() : whole.includes(value)) !== (not === '-')
  })
}
