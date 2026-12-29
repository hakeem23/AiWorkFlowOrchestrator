import { join } from 'node:path'
import { ProtocolError, type Tool as McpTool } from '@modelcontextprotocol/client'
import { z } from 'zod'
import { StepError } from '../engine/runner'
import { cleanAddress } from '../shared/connection'
import { PROJECT, PROJECT_TOOLS, Rule, Service, words, type NewSecrets, type NewService, type ServiceView, type Tool } from '../shared/tool'
import { slug, unique } from '../shared/workflow'
import { json, readJson, save } from '../store/files'
import type { Secrets } from '../store/settings'
import { connect, explain, type Asker, type Fixed, type Line } from './connect'
import { presetOf } from './presets'
import { hasTokens, ownClient, signInWithBrowser, type OwnClient, type Vault } from './sign-in'

const Stored = z.object({
  version: z.literal(1),
  /** The rules of the tools that belong to the app, by name. */
  project: z.record(z.string(), Rule).default({}),
  services: z.array(Service).default([])
})
type Stored = z.infer<typeof Stored>

/** Everything the app can use outside itself, with a rule for each tool. Sign-ins are kept encrypted and separate. */
export class Services {
  private last: Promise<unknown> = Promise.resolve()
  private readonly vaults = new Map<string, Vault>()
  private readonly found = new Map<string, Record<string, unknown>>()

  constructor(
    private readonly configDir: string,
    private readonly secrets: Secrets,
    private readonly openPage: (url: string) => Promise<void>
  ) {}

  async list(): Promise<ServiceView[]> {
    const { project, services } = await this.stored()
    const own: ServiceView = {
      id: PROJECT,
      name: 'Project folder',
      signIn: 'none',
      tools: PROJECT_TOOLS.map((t) => ({ ...t, rule: project[t.name] ?? t.rule })),
      ready: true
    }
    return [own, ...(await Promise.all(services.map(async (s) => ({ ...s, ready: s.tools.length > 0 && (await this.signedIn(s)) }))))]
  }

  /** Reaches the service, and only adds it when that works. */
  async add(input: NewService, signal: AbortSignal): Promise<void> {
    const preset = presetOf(input)
    const { services } = await this.stored()
    if (input.preset && services.some((s) => s.preset === input.preset)) throw new Error(`${preset!.name} is already in the list.`)
    const command = preset ? '' : input.command.trim()
    const address = preset?.address ?? (command ? undefined : webAddress(input.address))
    const name = preset?.name ?? (input.name.trim() || (address ? new URL(address).hostname : 'Program'))
    const target = {
      name,
      signIn: command ? ('none' as const) : input.signIn,
      ...(input.preset ? { preset: input.preset } : {}),
      ...(command ? { command } : { address })
    }
    const secret = await this.newSecret({ ...target, input }, signal)
    const tools = await this.look({ id: '', tools: [], ...target }, fixedVault(secret), signal)
    await this.change(async (all) => {
      const id = unique(input.preset ?? slug(name, 'service'), [PROJECT, ...all.services.map((s) => s.id)], '-')
      if (secret) await this.secrets.set(secretId(id), secret)
      all.services.push({ id, ...target, name: unique(name, all.services.map((s) => s.name)), tools })
    })
  }

  /** Reaches a service again and updates its tools. A new sign-in replaces the old one only if it works. */
  async check(id: string, input: NewSecrets | null, again: boolean, signal: AbortSignal): Promise<void> {
    const service = await this.one(id)
    const secret = input || again ? await this.newSecret({ ...service, input: input ?? NO_INPUT }, signal, await this.secrets.get(secretId(id))) : ''
    const tools = await this.look(service, secret ? fixedVault(secret) : this.vault(id), signal)
    await this.change(async (all) => {
      if (secret) await this.vault(id).set(secret)
      all.services = all.services.map((s) => (s.id === id ? { ...s, tools } : s))
    })
  }

  async remove(id: string): Promise<void> {
    await this.secrets.remove(secretId(id))
    await this.change((all) => (all.services = all.services.filter((s) => s.id !== id)))
  }

  async setRules(id: string, rules: Record<string, Rule>): Promise<void> {
    await this.change((all) => {
      if (id === PROJECT) all.project = { ...all.project, ...rules }
      else {
        all.services = all.services.map((s) =>
          s.id === id ? { ...s, tools: s.tools.map((t) => (Object.hasOwn(rules, t.name) ? { ...t, rule: ruleFor(t, rules[t.name]!) } : t)) } : s
        )
      }
    })
  }

  async open(id: string, signal: AbortSignal, ask?: Asker): Promise<Line> {
    return connect(await this.one(id), this.vault(id), signal, ask)
  }

  /** What the app has found out about a service by trying. It is never saved, because a service can change. */
  facts(id: string): Record<string, unknown> {
    if (!this.found.has(id)) this.found.set(id, {})
    return this.found.get(id)!
  }

  /** All secret values, to make sure that none of them ends up in an export. */
  async secretValues(): Promise<string[]> {
    const { services } = await this.stored()
    const texts = await Promise.all(services.map((s) => this.secrets.get(secretId(s.id))))
    const values = (data: unknown): string[] =>
      typeof data === 'string' ? [data, ...data.split(' ').slice(1)] : data && typeof data === 'object' ? Object.values(data).flatMap(values) : []
    return texts.filter(Boolean).flatMap((text) => {
      const { headers, env, tokens, client } = JSON.parse(text)
      return values([headers, env, tokens?.access_token, tokens?.refresh_token, client?.client_secret])
    })
  }

  private async one(id: string): Promise<Service> {
    const service = (await this.stored()).services.find((s) => s.id === id)
    if (!service) throw new Error('This service was removed.')
    return service
  }

  private async signedIn(service: Service): Promise<boolean> {
    if (service.signIn === 'none') return true
    const secret = await this.secrets.get(secretId(service.id))
    return service.signIn === 'browser' ? hasTokens(secret) : secret !== ''
  }

  /** Always the same object for a service, so that two steps never renew one sign-in at the same time. */
  private vault(id: string): Vault {
    const known = this.vaults.get(id)
    if (known) return known
    const vault: Vault = { get: () => this.secrets.get(secretId(id)), set: (text) => this.secrets.set(secretId(id), text) }
    this.vaults.set(id, vault)
    return vault
  }

  private async newSecret(
    { signIn, address, command, preset, input }: Pick<Service, 'signIn' | 'address' | 'command' | 'preset'> & { input: NewSecrets },
    signal: AbortSignal,
    before = ''
  ): Promise<string> {
    if (command) {
      const env = variables(input.env)
      return Object.keys(env).length ? JSON.stringify({ env } satisfies Fixed) : ''
    }
    if (signIn === 'browser') {
      const known = presetOf({ preset })
      const own = known?.ownClient ? clientFor(input, before, known.ownClient) : null
      return signInWithBrowser(address!, known?.scope, this.openPage, signal, own)
    }
    if (signIn === 'none') return ''
    const key = input.key.trim()
    if (!key) throw new Error('Enter the key.')
    const header = input.header.trim() || 'Authorization'
    if (!/^[A-Za-z0-9-]+$/.test(header)) throw new Error('This is not the name of a header.')
    if (!/^[\x20-\x7e]+$/.test(key)) throw new Error('This does not look like a key.')
    const email = input.email.trim()
    const value = email ? `Basic ${Buffer.from(`${email}:${key}`).toString('base64')}` : header.toLowerCase() === 'authorization' && !key.includes(' ') ? `Bearer ${key}` : key
    return JSON.stringify({ headers: { [header]: value } } satisfies Fixed)
  }

  /** Asks a service for its tools. Rules that the person set stay as they are. */
  private async look(service: Service, vault: Vault, signal: AbortSignal): Promise<Tool[]> {
    const known = presetOf(service)
    const line = await connect(service, vault, signal)
    try {
      const { tools } = await line.client.listTools(undefined, { signal })
      const offered = tools.filter((t) => !known?.skip?.test(t.name))
      if (!offered.length) throw new StepError(`${service.name} works, but offers no tools for this sign-in.`)
      if (known?.probe) {
        const refused = (said: string): StepError => new StepError(`${service.name} did not let the app in. It said: ${said.slice(0, 500)}`)
        const { isError, content } = await line.client.callTool({ name: known.probe.tool, arguments: known.probe.input }, { signal }).catch((error) => {
          throw error instanceof ProtocolError ? refused(error.message) : error
        })
        if (isError) throw refused(content[0]?.type === 'text' ? content[0].text : 'nothing')
      }
      return offered.map((t) => described(t, service))
    } catch (error) {
      signal.throwIfAborted()
      throw explain(error, service.name)
    } finally {
      await line.close()
    }
  }

  private async stored(): Promise<Stored> {
    return (await readJson(join(this.configDir, 'tools.json'), Stored)) ?? { version: 1, project: {}, services: [] }
  }

  // Changes run one by one, so that neither overwrites the other.
  private change(edit: (all: Stored) => unknown): Promise<void> {
    const next = this.last.then(async () => {
      const all = await this.stored()
      await edit(all)
      await save(join(this.configDir, 'tools.json'), json(all))
    })
    this.last = next.catch(() => {})
    return next
  }
}

const NO_INPUT: NewSecrets = { key: '', email: '', header: '', env: '', clientId: '', clientSecret: '' }
const secretId = (id: string): string => `tool:${id}`
const fixedVault = (secret: string): Vault => ({ get: async () => secret, set: async (text) => void (secret = text) })

/** A tool that writes to other people can be blocked, but it never goes ahead without a question. */
const ruleFor = ({ sends }: Pick<Tool, 'sends'>, rule: Rule): Rule => (sends && rule === 'allow' ? 'ask' : rule)

/** The app that the person registered at the service. Empty fields mean the one from before. */
function clientFor({ clientId, clientSecret }: NewSecrets, before: string, { id: form, hint }: { id: RegExp; hint: string }): OwnClient {
  const [id, secret] = [clientId.trim(), clientSecret.trim()]
  const known = ownClient(before)
  if (!id && !secret && known) return known
  if (!id || !secret) throw new Error('Enter the client ID and the client secret.')
  if (!form.test(id)) throw new Error(`This is not a client ID. ${hint}`)
  if (!/^[\x21-\x7e]+$/.test(secret)) throw new Error('This does not look like a client secret.')
  return { id, secret }
}

function described(tool: McpTool, { name, tools, preset }: Pick<Service, 'name' | 'tools' | 'preset'>): Tool {
  const known = presetOf({ preset })
  const reads = tool.annotations?.readOnlyHint ?? known?.reads.test(tool.name) ?? false
  const before = tools.find((t) => t.name === tool.name)
  // If a tool that only read something can now change something, the person has to look at it again.
  const keep = before && (reads || !before.reads)
  const sends = known?.sends?.test(tool.name)
  return {
    name: tool.name,
    title: tool.title ?? tool.annotations?.title ?? words(tool.name, known?.names ?? name),
    description: (tool.description ?? '').trim().slice(0, 4000),
    reads,
    ...(sends ? { sends } : {}),
    rule: ruleFor({ sends }, keep ? before.rule : reads ? 'allow' : 'ask')
  }
}

/** An address for a server on the internet, or on this computer. Keys belong in the field for them. */
function webAddress(text: string): string {
  const clean = cleanAddress(text)
  const { search } = new URL(text.trim())
  return clean + search
}

/** Reads lines such as "NAME=value". */
function variables(text: string): Record<string, string> {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean)
  return Object.fromEntries(
    lines.map((line) => {
      const [, name, value] = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line) ?? []
      if (!name) throw new Error('Write one variable per line, such as NAME=value.')
      return [name, value!]
    })
  )
}
