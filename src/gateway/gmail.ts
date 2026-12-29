import type { AskService, LookUp, Preset } from './presets'

/** The parts of an email that Google's server sends. Everything can be missing. */
interface Message {
  id?: string
  threadId?: string
  labelIds?: string[]
  sender?: string
  toRecipients?: string[]
  ccRecipients?: string[]
  addressDisplayNames?: { displayName?: string; emailAddress?: string }[]
  date?: string
  subject?: string
  snippet?: string
  plaintextBody?: string
  attachments?: { filename?: string }[]
}

const MAX_TEXT = 1500
const oneLine = (text: string): string => text.replace(/\s+/g, ' ').trim()
const dateText = (date: string): string =>
  Number.isNaN(Date.parse(date)) ? date : new Date(date).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })

function show(m: Message): string {
  // Anyone can call themselves anything, so the address is always there too.
  const person = (address: string): string => {
    const name = m.addressDisplayNames?.find((n) => n.emailAddress === address)?.displayName
    return oneLine(name && !address.includes('<') ? `${name} <${address}>` : address)
  }
  const text = (m.plaintextBody ?? m.snippet ?? '').trim()
  return [
    m.sender && `From: ${person(m.sender)}`,
    m.toRecipients?.length && `To: ${m.toRecipients.map(person).join(', ')}`,
    m.ccRecipients?.length && `Cc: ${m.ccRecipients.map(person).join(', ')}`,
    m.date && `Date: ${dateText(m.date)}`,
    `Subject: ${oneLine(m.subject ?? '') || '(none)'}`,
    m.attachments?.length && `Attachments: ${m.attachments.map((a) => oneLine(a.filename ?? 'a file')).join(', ')}`,
    text && `\n${text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}…` : text}`
  ]
    .filter(Boolean)
    .join('\n')
}

const message: Omit<LookUp, 'label'> = {
  tool: 'get_message',
  input: (messageId) => ({ messageId }),
  show: (answer: Message) => show(answer)
}
const label: Omit<LookUp, 'label'> = {
  tool: 'list_labels',
  input: () => ({}),
  show: ({ labels }: { labels?: { labelId?: string; name?: string }[] }, id) => labels?.find((l) => l.labelId === id)?.name ?? id
}

const addresses = (text: string): string[] => text.toLowerCase().match(/[^\s<>,;:"'()]+@[^\s<>,;:"'()]+/g) ?? []

/**
 * Whoever writes an email can ask in it for a copy to someone else, and a model may fall for that. So the app looks by itself who was
 * part of the email that is answered. It does not take the word of the model for it.
 */
async function strangers(input: Record<string, unknown>, ask: AskService): Promise<string> {
  const id = input.replyToMessageId
  const to = [input.to, input.cc, input.bcc].flat().filter(Boolean).map(String)
  if (!id || !to.length) return ''
  try {
    const { sender, toRecipients = [], ccRecipients = [] } = (await ask('get_message', { messageId: id })) as Message
    const known = [sender ?? '', ...toRecipients, ...ccRecipients].flatMap(addresses)
    const others = to.flatMap((text) => (addresses(text).length ? addresses(text) : [text])).filter((address) => !known.includes(address))
    if (!others.length) return ''
    return `Look at who gets this. ${[...new Set(others)].join(', ')} ${others.length === 1 ? 'was' : 'were'} not part of the email that it answers.`
  } catch {
    return 'Look at who gets this. The app could not find out who was part of the email that it answers.'
  }
}

/** A model can take up an email again that has its answer already. Or the person wrote one on their phone, while the run was waiting. */
async function answered({ replyToMessageId: id }: Record<string, unknown>, ask: AskService): Promise<string> {
  if (!id) return ''
  try {
    const { threadId } = (await ask('get_message', { messageId: id })) as Message
    if (!threadId) return ''
    const { messages = [] } = (await ask('get_thread', { threadId, messageFormat: 'MINIMAL' })) as { messages?: Message[] }
    const at = messages.findIndex((m) => m.id === id)
    const mine = at < 0 ? undefined : messages.slice(at + 1).findLast((m) => m.labelIds?.includes('SENT'))
    return mine ? `You already wrote in this conversation after that email${mine.date ? `, on ${dateText(mine.date)}` : ''}.` : ''
  } catch {
    return '' // This is only a help.
  }
}

interface Found {
  threads?: { messages?: Message[] }[]
  nextPageToken?: string
}
type Search = (input: Record<string, unknown>) => Promise<Found>

/** With a minus in front, it would mean the opposite. */
const SECONDS = /(?<![-\w])after:(\d{9,10})\b/i
const DAY = 24 * 60 * 60_000
const MAX_PAGES = 10

/**
 * Finds what is new since an exact time, so that no model has to compare times. They make mistakes with that, and then answer old emails again.
 * Google says for its API that a search takes a time in seconds, but not for this server. So the app tries that out first.
 */
async function newSince(input: Record<string, unknown>, search: Search, facts: Record<string, unknown>): Promise<object | null> {
  const query = String(input.query ?? '')
  const start = Number(SECONDS.exec(query)?.[1]) * 1000
  if (!start) return null
  facts.takesSeconds ||= await takesSeconds(search)
  const { threads = [], nextPageToken } = facts.takesSeconds ? await search(input) : await byDate(input, start, search)
  const time = new Date(start).toISOString().replace('.000', '')
  const note = threads.length
    ? `The app checked the times: each of these has an email after ${time} that fits the search.${nextPageToken ? ' There are more.' : ''}`
    : `The app checked the times: there is no email after ${time} that fits the search.`
  return { note, ...(nextPageToken ? { nextPageToken } : {}), threads }
}

/** After a time long ago there are emails, and after one far ahead there are none. */
async function takesSeconds(search: Search): Promise<boolean> {
  const finds = async (seconds: number): Promise<boolean> => !!(await search({ query: `after:${seconds}`, pageSize: 1 })).threads?.length
  try {
    return (await finds(1_000_000_000)) && !(await finds(9_999_999_999))
  } catch {
    return false // Perhaps it only takes dates. If it was something else, the next search fails too.
  }
}

/** Searches with a date, and leaves out what is older. An email without a readable time stays in, so that none gets lost. */
async function byDate({ view: _, pageToken, ...input }: Record<string, unknown>, start: number, search: Search): Promise<Found> {
  // For Google, a date begins at midnight in California. So this takes one day more, wherever the person is.
  const day = new Date(start - DAY).toISOString().slice(0, 10).replaceAll('-', '/')
  const query = String(input.query).replace(SECONDS, `after:${day}`)
  const notMine = /-from:me\b/i.test(query)
  const isNew = (m: Message): boolean => !(Date.parse(m.date ?? '') < start) && !(notMine && m.labelIds?.includes('SENT'))
  const threads: Found['threads'] = []
  let nextPageToken = pageToken as string | undefined
  for (let page = 0; page < MAX_PAGES; page++) {
    const found = await search({ ...input, query, pageSize: 50, ...(nextPageToken ? { pageToken: nextPageToken } : {}) })
    const fresh = (found.threads ?? []).filter(({ messages }) => !messages?.length || messages.some(isNew))
    threads.push(...fresh)
    // The newest come first. So nothing new can follow a page without anything new.
    nextPageToken = fresh.length ? found.nextPageToken : undefined
    if (!nextPageToken) break
  }
  return { threads, nextPageToken }
}

const EMAIL = ['to', 'cc', 'bcc', 'subject', 'body', 'replyToMessageId', 'includeSignature']

/** Google's own server for Gmail. */
export const GMAIL: Preset = {
  name: 'Gmail',
  names: 'Gmail',
  address: 'https://gmailmcp.googleapis.com/mcp/v1',
  // Reading, writing, sending, labels and the trash. Not deleting for good, and not the settings, such as forwarding.
  scope: 'https://www.googleapis.com/auth/gmail.modify',
  reads: /^(search|get|list)_/,
  sends: /^(send_message|forward)$/,
  // "reply" does not say who gets the email, and "send_message" can answer an email too. Filters belong to the settings.
  skip: /^(reply|create_filter)$/,
  // Google has no sign-in for apps that nobody registered, so each person does that once, for free.
  ownClient: { id: /^[\w.-]+\.apps\.googleusercontent\.com$/, hint: 'The client ID ends with .apps.googleusercontent.com.' },
  // Google lists its tools to anyone. Only a real question shows that the sign-in works.
  probe: { tool: 'list_labels', input: {} },
  // An email can have an HTML version that says something else than its plain text. A saved draft or an attachment is not visible
  // in the question to the person. So only the inputs that the person can read and judge are passed on.
  takes: {
    send_message: EMAIL,
    create_draft: EMAIL,
    update_draft: ['draftId', ...EMAIL.slice(0, 5)],
    forward: ['messageId', 'to', 'cc', 'bcc', 'forwardText', 'includeSignature']
  },
  async warn(tool, input, ask) {
    if (!/^(send_message|create_draft)$/.test(tool)) return ''
    return (await Promise.all([strangers(input, ask), answered(input, ask)])).filter(Boolean).join(' ')
  },
  carryOut: async (tool, input, ask, facts) => (tool === 'search_threads' ? newSince(input, (more) => ask(tool, more), facts) : null),
  lookUps: {
    messageId: { ...message, label: 'Email' },
    replyToMessageId: { ...message, label: 'In reply to', none: 'Nothing. This is a new email.' },
    threadId: {
      label: 'Conversation',
      tool: 'get_thread',
      input: (threadId) => ({ threadId, messageFormat: 'MINIMAL' }),
      show({ messages = [] }: { messages?: Message[] }) {
        const last = messages.at(-1)
        if (!last) return '(No emails)'
        return messages.length > 1 ? `${messages.length} emails. The last one:\n${show(last)}` : show(last)
      }
    },
    draftId: { label: 'Draft', tool: 'get_draft', input: (draftId) => ({ draftId }), show: (answer: Message) => show(answer) },
    labelId: { ...label, label: 'Label' },
    labelIds: { ...label, label: 'Labels' },
    addLabelIds: { ...label, label: 'Add labels' },
    removeLabelIds: { ...label, label: 'Remove labels' }
  }
}
