import {
  ProtocolError,
  ProtocolErrorCode,
  SdkHttpError,
  type CallToolResult,
  type Client,
  type ElicitRequestParams,
  type ElicitResult,
  type Tool as McpTool
} from '@modelcontextprotocol/client'
import { Clock, StepError, type Hooks, type ToolDef, type ToolResult, type Workbench } from '../engine/runner'
import type { Ask } from '../shared/run'
import { PROJECT, findTool, splitRef, toolRef, toolTitle, words, type ServiceView } from '../shared/tool'
import { unique, usesProject, type AiStep } from '../shared/workflow'
import { SignInError, explain, type Asker, type Line } from './connect'
import { contentOf, formOf } from './forms'
import { presetOf, type AskService, type LookUp, type Preset } from './presets'
import type { ProjectDesk } from './project'
import type { Services } from './services'

/** The longest name a model can call is 64 characters, and Claude Code puts "mcp__app__" in front. */
const MAX_NAME = 54
const MAX_RESULT = 80_000
const CALL_MS = 3 * 60_000
/** The longest time that a timer can have. */
const NEVER = 2 ** 31 - 1
/** With these errors, a service says that it did not even start. After any other one, something may have happened already. */
const NOT_STARTED: number[] = [
  ProtocolErrorCode.ParseError,
  ProtocolErrorCode.InvalidRequest,
  ProtocolErrorCode.MethodNotFound,
  ProtocolErrorCode.InvalidParams,
  ProtocolErrorCode.MissingRequiredClientCapability,
  ProtocolErrorCode.UnsupportedProtocolVersion
]

interface Bound {
  ref: string
  name: string
  line: Lines
  tool: McpTool
  preset?: Preset
}
type Values = Record<string, unknown>

/** Opens everything a step can use. The rules are checked here for every single call, whichever model asks. */
export async function openWorkbench(
  step: AiStep,
  services: Services,
  hooks: Hooks,
  openProject: () => Promise<ProjectDesk>,
  callMs = CALL_MS
): Promise<Workbench> {
  const lines = new Map<string, Lines>()
  const close = async (): Promise<void> => void (await Promise.all([...lines.values()].map((l) => l.close())))
  try {
    const project = usesProject(step) ? await openProject() : null
    const known = await services.list()
    const bound = new Map<string, Bound>()
    for (const ref of Object.keys(step.tools)) {
      const { service: id, tool: name } = splitRef(ref)
      const { service, tool } = findTool(known, ref)
      if (tool?.rule === 'block') throw new StepError(`"${toolTitle(known, ref)}" is blocked on the Tools screen.`)
      if (id === PROJECT) continue
      if (!service) throw new StepError(`${words(id)} is not connected. Connect it on the Tools screen, then try this step again.`)
      let line = lines.get(id)
      if (!line) {
        hooks.notice(`Connecting to ${service.name}`)
        const open = (signal: AbortSignal, ask: Asker): Promise<Line> => services.open(id, signal, ask)
        lines.set(id, (line = new Lines(service.name, open, (question) => passOn(question, service, hooks), hooks.signal, callMs)))
      }
      // Always the newest description, because it says how the tool has to be used.
      const live = (await line.tools()).find((t) => t.name === name)
      if (!live) throw new StepError(`${service.name} does not offer "${tool?.title ?? words(name)}" any more. Test it on the Tools screen.`)
      const short = unique(`${id}_${name}`.replace(/[^A-Za-z0-9_-]+/g, '_').slice(0, MAX_NAME - 3), bound.keys(), '-')
      const preset = presetOf(service)
      bound.set(short, { ref, name, line, tool: limited(live, preset?.takes?.[name]), preset })
    }
    return {
      tools: [...bound].map(([name, { tool }]): ToolDef => ({ name, description: tool.description ?? '', input: { ...tool.inputSchema } })),
      call: (name, input) => {
        const target = bound.get(name)
        return target ? use(target, step, services, hooks, input) : Promise.resolve({ text: `There is no tool called ${name}.`, failed: true })
      },
      project: project?.access ?? null,
      files: project?.files ?? [],
      finish: async () => (await project?.finish()) ?? [],
      close
    }
  } catch (error) {
    await close()
    throw error
  }
}

/** Leaves out the inputs of a tool that the person could not judge. */
function limited(tool: McpTool, takes?: string[]): McpTool {
  if (!takes) return tool
  const { properties = {}, required, $defs: _, ...rest } = tool.inputSchema
  const names = takes.filter((name) => Object.hasOwn(properties, name))
  return {
    ...tool,
    description: `${tool.description ?? ''}\n\nIn this app, this tool only takes: ${names.join(', ')}. Ignore what the text above says about others.`,
    inputSchema: {
      ...rest,
      properties: Object.fromEntries(names.map((name) => [name, properties[name]!])),
      ...(required ? { required: required.filter((name) => names.includes(name)) } : {}),
      additionalProperties: false
    }
  }
}

const isEmpty = (value: unknown): boolean => value === null || value === undefined || value === '' || (Array.isArray(value) && !value.length)

async function use(bound: Bound, step: AiStep, services: Services, hooks: Hooks, input: unknown): Promise<ToolResult> {
  const { ref, name, line, tool, preset } = bound
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { text: 'This tool needs an object with named values.', failed: true }
  let values = input as Values
  const takes = preset?.takes?.[name]
  if (takes) {
    const others = Object.keys(values).filter((key) => !takes.includes(key))
    const wrong = others.filter((key) => !isEmpty(values[key]))
    if (wrong.length) return { text: `Nothing was done. In this app, this tool does not take ${wrong.join(', ')}. It only takes: ${takes.join(', ')}.`, failed: true }
    values = Object.fromEntries(Object.entries(values).filter(([key]) => takes.includes(key)))
  }
  // Read again each time, so that a tool blocked during the run stops at once.
  const known = await services.list()
  const { service, tool: saved } = findTool(known, ref)
  const title = toolTitle(known, ref)
  let started = Date.now()
  const log = (event: string): Promise<void> => hooks.log(event, { tool: ref, input: cut(JSON.stringify(values), 2000), ms: Date.now() - started })
  if (!service || !saved || saved.rule === 'block') {
    await log('tool blocked')
    return { text: `The person blocked the tool "${title}".`, failed: true }
  }
  let fields = fieldsOf(values, tool)
  let changed = ''
  if (step.tools[ref] !== 'allow' || saved.sends) {
    const view = await shown(bound, values, service, hooks)
    fields = view.fields
    const decision = await hooks.ask({ tool: ref, title, ...view, canRepeat: !saved.sends })
    if (!decision.allow) return refused(decision.reason)
    // Only what the page offered to change.
    const edits = fields.flatMap((f) => (f.name !== undefined && Object.hasOwn(decision.changes ?? {}, f.name) ? [{ ...f, name: f.name, value: decision.changes![f.name]! }] : []))
    const real = edits.filter((f) => f.value !== values[f.name])
    values = { ...values, ...Object.fromEntries(real.map((f) => [f.name, f.value])) }
    fields = fields.map((f) => real.find((r) => r.name === f.name) ?? f)
    if (real.length) changed = `\n\nThe person changed what you wrote, and their version was used:\n${real.map((f) => `${f.label}: ${f.value}`).join('\n')}`
    started = Date.now()
  }
  hooks.notice(`Using ${title}`)
  const ended = saved.reads ? null : await hooks.changing(title, short(fields))
  /** For questions that the app has itself on the way. */
  const ask: AskService = async (other, input) => {
    if (input !== values) await hooks.log('asked by the app', { tool: toolRef(service.id, other), input: JSON.stringify(input) })
    const answer = await line.call(other, input, true)
    if (answer.isError) throw new StepError(textOf(answer))
    return dataOf(answer)
  }
  try {
    const own = await preset?.carryOut?.(name, values, ask, services.facts(service.id))
    const result = own ? { content: [{ type: 'text' as const, text: JSON.stringify(own) }] } : await line.call(name, values, saved.reads)
    await ended?.(result.isError ? 'failed' : 'done')
    await log(result.isError ? 'tool failed' : 'tool used')
    const text = textOf(result)
    if (saved.reads) hooks.read(title, result.isError ? cut(text, 500) : '')
    return { text: (result.isError ? `This did not work. ${text}` : text) + changed, failed: result.isError === true }
  } catch (error) {
    if (hooks.signal.aborted) throw hooks.signal.reason
    const refusal = error instanceof ProtocolError ? NOT_STARTED.includes(error.code) : error instanceof SdkHttpError && error.status < 500
    if (refusal) await ended?.('failed')
    await log('tool failed')
    const problem = error instanceof ProtocolError ? new StepError(error.message) : explain(error, title.split(':')[0]!)
    if (problem instanceof SignInError) {
      hooks.fail(problem.message)
      throw problem
    }
    if (saved.reads) hooks.read(title, cut(problem.message, 500))
    return {
      text:
        saved.reads || refusal
          ? `This did not work. ${problem.message}`
          : `Something went wrong while this was being sent, so nobody knows whether it worked. ${problem.message} Look whether it was done before you try again.`,
      failed: true
    }
  }
}

/** What the person sees before a tool is used. An id says nothing to people, so the app looks up what is behind it. */
async function shown({ name, tool, line, preset }: Bound, values: Values, service: ServiceView, hooks: Hooks): Promise<Pick<Ask, 'fields' | 'warning'>> {
  const answers = new Map<string, Promise<unknown>>()
  const look = async (other: string, input: Values): Promise<unknown> => {
    const rule = service.tools.find((t) => t.name === other)?.rule
    if (!rule || rule === 'block') throw new Error('This tool is blocked.')
    hooks.notice(`Looking up what ${toolTitle([service], toolRef(service.id, name))} is about`)
    await hooks.log('looked up for the person', { tool: toolRef(service.id, other), input: JSON.stringify(input) })
    return dataOf(await line.call(other, input, true))
  }
  const get = (other: string, input: Values): Promise<unknown> => {
    const key = JSON.stringify([other, input])
    if (!answers.has(key)) answers.set(key, look(other, input))
    return answers.get(key)!
  }
  const ask = async ({ tool: other, input, show }: LookUp, id: string): Promise<string> => {
    try {
      return show(await get(other, input(id)), id)
    } catch {
      hooks.signal.throwIfAborted()
      return `The app could not find out what this is: ${id}`
    }
  }
  const order = preset?.takes?.[name] ?? Object.keys(values)
  const known = order.filter((input) => !isEmpty(values[input]) || (preset?.lookUps?.[input]?.none && Object.hasOwn(tool.inputSchema.properties ?? {}, input)))
  const warning = preset?.warn?.(name, values, get)
  const fields = await Promise.all(
    known.map(async (input) => {
      const lookUp = preset?.lookUps?.[input]
      if (lookUp && isEmpty(values[input])) return { label: lookUp.label, value: lookUp.none! }
      if (lookUp) {
        const texts = await Promise.all([values[input]].flat().map((id) => ask(lookUp, String(id))))
        return { label: lookUp.label, value: texts.join(texts.some((t) => t.includes('\n')) ? '\n\n' : ', ') }
      }
      const [field] = fieldsOf({ [input]: values[input] }, tool)
      return canChange(input, values[input], tool) ? { ...field!, name: input } : field!
    })
  )
  return { fields, warning: (await warning) || undefined }
}

/** Texts can be corrected before they are sent. Ids and fixed choices cannot, because a small slip would change their meaning. */
function canChange(name: string, value: unknown, tool: McpTool): boolean {
  const schema = tool.inputSchema.properties?.[name] as { type?: unknown; enum?: unknown; format?: unknown } | undefined
  return typeof value === 'string' && schema?.type === 'string' && !schema.enum && !schema.format && !/(^id|[_-]id|Id|[Kk]ey|[Tt]oken)s?$/.test(name)
}

/** The answer of a tool as data, whichever of the two ways the service uses. */
function dataOf(result: CallToolResult): unknown {
  if (result.isError) throw new Error(textOf(result))
  const [first] = result.content
  return result.structuredContent ?? JSON.parse(first?.type === 'text' ? first.text : '')
}

/** A question of the service itself, such as whether this app may write to someone. Neither the app nor a model answers it. */
async function passOn(question: ElicitRequestParams, { id, name }: ServiceView, hooks: Hooks): Promise<ElicitResult> {
  const form = formOf(question)
  if (!form) {
    await hooks.log('question declined', { service: id, message: cut(String(question.message), 500) })
    return { action: 'decline' }
  }
  const decision = await hooks.ask({ tool: toolRef(id, ''), title: `${name} asks you something`, fields: [], canRepeat: false, form })
  const content = decision.allow ? contentOf(form, decision.answers ?? {}) : null
  return content ? { action: 'accept', content } : { action: 'decline' }
}

export const refused = (reason: string): ToolResult => ({
  text: `The person did not allow this.${reason.trim() ? ` They said: ${reason.trim()}` : ''} Do not try to get the same result in another way.`,
  failed: true
})

/** One connection to a service. It opens again by itself when the service has forgotten it. */
class Lines {
  private line: Promise<Line> | null = null
  /** The time limits of the calls that are going on. */
  private readonly clocks = new Set<Clock>()
  private questions = 0

  constructor(
    private readonly name: string,
    private readonly open: (signal: AbortSignal, ask: Asker) => Promise<Line>,
    private readonly answer: Asker,
    private readonly signal: AbortSignal,
    private readonly callMs: number
  ) {}

  private get client(): Promise<Client> {
    this.line ??= this.open(this.signal, (question) => this.ask(question))
    return this.line.then((l) => l.client)
  }

  /** The service asks the person something. A call does not run out of time while they think. */
  private async ask(question: ElicitRequestParams): Promise<ElicitResult> {
    this.questions++
    for (const clock of this.clocks) clock.hold()
    try {
      return await this.answer(question)
    } finally {
      if (!--this.questions) for (const clock of this.clocks) clock.restart()
    }
  }

  async tools(): Promise<McpTool[]> {
    try {
      return (await (await this.client).listTools(undefined, { signal: this.signal })).tools
    } catch (error) {
      this.signal.throwIfAborted()
      throw explain(error, this.name)
    }
  }

  private async send(name: string, values: Values): Promise<CallToolResult> {
    const client = await this.client
    const clock = new Clock(this.callMs)
    this.clocks.add(clock)
    try {
      // The time limit of the package would go on while the person answers a question of the service.
      const options = { signal: AbortSignal.any([this.signal, clock.signal]), timeout: NEVER, onprogress: () => clock.restart() }
      return await client.callTool({ name, arguments: values }, options)
    } catch (error) {
      if (clock.signal.aborted) throw new StepError(`${this.name} did not answer in time.`)
      throw error
    } finally {
      clock.hold()
      this.clocks.delete(clock)
    }
  }

  async call(name: string, values: Values, safe: boolean): Promise<CallToolResult> {
    try {
      return await this.send(name, values)
    } catch (error) {
      this.signal.throwIfAborted()
      if (error instanceof ProtocolError || (error instanceof StepError && !error.retry)) throw error
      // 404 means that the service does not know this connection any more, so nothing was done. Reading can always be repeated.
      const again = error instanceof SdkHttpError ? error.status === 404 || (safe && error.status >= 500) : safe
      if (!again) throw error
      await this.close()
      return this.send(name, values)
    }
  }

  async close(): Promise<void> {
    const line = this.line
    this.line = null
    await line?.then((l) => l.close()).catch(() => {})
  }
}

/** What the person sees before a tool is used: everything that would be sent, with readable names. */
export function fieldsOf(values: Values, tool?: Pick<McpTool, 'inputSchema'>): Ask['fields'] {
  const known = tool?.inputSchema.properties ?? {}
  return Object.entries(values)
    .filter(([, value]) => value !== undefined)
    .map(([name, value]) => {
      const title = (known[name] as { title?: unknown } | undefined)?.title
      return { label: typeof title === 'string' && title ? title : words(name), value: valueText(value) }
    })
}

function valueText(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'boolean') return value ? 'Yes' : 'No'
  if (Array.isArray(value) && value.length && value.every((v) => typeof v === 'string')) return value.join(', ')
  return JSON.stringify(value, null, 2)
}

/** One line for the list of what a step did. */
export const short = (fields: Ask['fields']): string =>
  cut(fields.map((f) => `${f.label}: ${cut(f.value.replace(/\s+/g, ' ').trim(), 200)}`).join(' · '), 600)

const cut = (text: string, max: number): string => (text.length > max ? `${text.slice(0, max)}…` : text)

function textOf(result: CallToolResult): string {
  const parts = result.content.map((part) => {
    if (part.type === 'text') return part.text
    if (part.type === 'resource') return 'text' in part.resource ? part.resource.text : `(A file: ${part.resource.uri})`
    if (part.type === 'resource_link') return `${part.name}: ${part.uri}`
    return `(${part.type === 'image' ? 'A picture' : 'A sound'}. Only text can be read here.)`
  })
  const text = parts.join('\n\n').trim() || (result.structuredContent ? JSON.stringify(result.structuredContent) : '(Empty answer)')
  if (text.length <= MAX_RESULT) return text
  return `${text.slice(0, MAX_RESULT)}\n\n(Cut off here. ${text.length - MAX_RESULT} more characters were left out. Ask for less at a time.)`
}
