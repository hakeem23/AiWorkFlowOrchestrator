import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { StepError, type StepCall, type Workbench } from '../engine/runner'
import { READING } from '../gateway/reading'
import { serve, type Gate } from '../gateway/server'
import { withWorking } from '../gateway/working'
import type { Connection, Model } from '../shared/connection'
import { inTurn, lastWords, openLine, type Failed, type Line as OpenLine } from '../system/line'
import { findProgram, startProgram } from '../system/programs'
import { declined, explainStatus, late, lost, notStarted } from './errors'
import type { Browser, Check, ModelAdapter } from './index'
import { Meter, cutOff, guessTokens, maxOutput, overLimit } from './prices'

// Runs the official Grok Build program that is installed on this computer, in the way that it offers to other apps. The
// person signs in on the page of Grok, and Grok Build keeps that sign-in in a folder of this app. This app never reads it.
// Each step gets a new folder for everything else, because Grok Build saves every conversation. It is deleted afterwards.

const MISSING = 'Grok Build is not installed on this computer. Get it from docs.grok.com/build.'
const TOO_OLD = 'This app needs a newer Grok Build. Run "grok update" in a terminal, then try again.'
const SIGN_IN = 'Grok did not accept the sign-in. Sign in again on the Models screen, then try again.'
const NO_LIST =
  'Grok did not say which models you can use. Check the internet connection. If that is fine, the sign-in has ended, so sign in again on the Models screen.'
const SIGN_IN_MINUTES = 5
const AUTH = 'auth.json'
/** The tool server of this app, as the model sees it. */
const APP = 'app'
/** How Grok Build offers the tools of a server. It has no way to work without these two. */
const OWN = ['search_tool', 'use_tool']

/**
 * Everything that a step did not ask for is off. Without that, Grok Build also sends every answer to a model again, for one
 * line in a list that nobody sees. A tool can wait for the person for a week. This app tries again by itself, so Grok Build
 * only does that for a moment: it knows what was already done, but it would go on for minutes.
 */
const setup = (gate: Gate | null, model: string): string => `# Written by AiWorkFlowOrchestrator.
[features]
title_refresh = false
turn_summary = false
session_recap = false
feedback = false
managed_config = false
session_search = false
codebase_indexing = false
web_fetch = false

[memory]
enabled = false

[subagents]
enabled = false

[workflows]
enabled = false

[telemetry]
trace_upload = false

[mcp]
max_output_bytes = 1000000

[models]
max_retries = 2
rate_limit_retry_threshold = 1
${model ? `session_summary = ${JSON.stringify(model)}\n` : ''}${gate ? `\n[mcp_servers.${APP}]\nurl = ${JSON.stringify(gate.address)}\nbearer_token_env_var = "AIWF_GATE"\ntool_timeout_sec = 604800\n` : ''}`

/** Names the only tools there are. Without this list, Grok Build brings many of its own, and some never ask. */
const PROFILE = `---
name: step
description: One step of a workflow
tools: ${OWN.join(', ')}
---
You do one step of a workflow.
`
/** One of the two tools can take its input from any file on the computer. This stops that. */
const DENY = ['Read', 'Grep', 'Edit', 'Bash', 'WebFetch'].flatMap((name) => ['--deny', name])

const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

/** A connection that uses the Grok or X plan of the person. `home` is the folder where Grok Build keeps the sign-in. */
export function grokAdapter(connection: Connection, home: string): ModelAdapter {
  async function check(browser?: Browser): Promise<Check> {
    const signal = browser?.signal ?? AbortSignal.timeout(60_000)
    try {
      if (browser) {
        // The old sign-in stays until the new one worked. Grok Build would also not ask again while there is one.
        const next = join(home, 'next')
        await rm(next, { recursive: true, force: true })
        await visit(next, signal, signIn, { page: true })
        await inTurn(home, () => rename(join(next, AUTH), join(home, AUTH)))
        await rm(next, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
      return await visit(home, signal, async (line) => {
        if (!line.signedIn) throw new StepError(SIGN_IN)
        if (!line.answered) throw new StepError(NO_LIST, true)
        const { meta } = await line.ask('_x.ai/auth/check_subscription', {})
        const plan = typeof meta?.subscription_tier === 'string' ? meta.subscription_tier.replaceAll('_', ' ').trim() : ''
        return { account: /^[\w +]{2,30}$/.test(plan) ? `Grok account (${plan})` : 'Grok account', billing: 'plan', models: modelsFrom(line.models) }
      })
    } catch (error) {
      throw signal.aborted && !browser ? late('Grok') : error
    }
  }
  return {
    check,
    run: (call) => run(call, connection, home),
    async signOut() {
      const done =
        findGrok() !== null &&
        (await visit(home, AbortSignal.timeout(20_000), (line) => line.ask('_x.ai/auth/logout', {})).then(
          () => true,
          () => false
        ))
      // Files without the sign-in may stay, for example while a step still uses them.
      await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch((error) => {
        if (!done) throw error
      })
    }
  }
}

/** Grok Build opens the page by itself, so this app must not do that too. */
async function signIn(line: Line): Promise<void> {
  const way = line.ways.find((id) => id !== 'cached_token' && id !== 'xai.api_key')
  if (!way) throw new StepError(TOO_OLD)
  let late: NodeJS.Timeout | undefined
  const limit = new Promise<never>((_, fail) => {
    late = setTimeout(() => fail(new Error(`Nobody signed in within ${SIGN_IN_MINUTES} minutes.`)), SIGN_IN_MINUTES * 60_000)
  })
  await Promise.race([line.ask('authenticate', { methodId: way, _meta: { headless: true } }), limit]).finally(() => clearTimeout(late))
}

interface Listed {
  modelId: string
  name?: string
  _meta?: { reasoningEfforts?: { value: string; default?: boolean }[] }
}

const modelsFrom = (list: Listed[]): Model[] =>
  list.filter(({ modelId }) => !/imagine|multi-agent/.test(modelId)).map(({ modelId, name, _meta }) => {
    const known = _meta?.reasoningEfforts ?? []
    const efforts = EFFORTS.filter((level) => known.some((e) => e.value === level))
    const usual = known.find((e) => e.default)?.value
    return { id: modelId, name: (name || modelId).replace(/^grok-/, 'Grok '), efforts, ...(usual && efforts.includes(usual) ? { defaultEffort: usual } : {}), tools: true }
  })

async function run(call: StepCall, connection: Connection, home: string): Promise<string> {
  const state = { acted: false }
  return call.request(async () => {
    try {
      return await once(call, connection, home, state)
    } catch (error) {
      // Starting over would do everything a second time, so the person decides about that.
      if (state.acted && error instanceof StepError && error.retry) throw new StepError(error.message)
      throw error
    }
  })
}

async function once(call: StepCall, connection: Connection, home: string, state: { acted: boolean }): Promise<string> {
  const name = connection.models.find((m) => m.id === call.model)?.name ?? call.model
  // Only to stop a step that costs too much before it starts. Grok Build has no setting for the longest answer.
  maxOutput({ provider: 'grok', model: call.model, input: guessTokens(call.system + call.prompt), maxCostUsd: call.maxCostUsd, modelMax: 128_000 })
  const bench = call.tools && withWorking(call.tools, call)
  const gate = bench && (await serve(watched(bench, state)))
  try {
    const args = ['--model', call.model, ...(call.effort ? ['--reasoning-effort', call.effort] : [])]
    return await visit(home, call.signal, (line) => work(line, call, bench, name), { gate, model: call.model, args })
  } finally {
    await gate?.close()
  }
}

const watched = (bench: Workbench, state: { acted: boolean }): Workbench => ({
  ...bench,
  call(name, input) {
    if (!READING.includes(name)) state.acted = true
    return bench.call(name, input)
  }
})

/** Gives the step to the model, and answers what Grok Build asks on the way. */
async function work(line: Line, call: StepCall, bench: Workbench | null, name: string): Promise<string> {
  // It would open a page for that by itself, in the middle of a run. So it never gets to that point.
  if (!line.signedIn) throw new StepError(SIGN_IN)
  if (!line.answered) throw new StepError(NO_LIST, true)
  const meter = new Meter('grok', call.model, call.onUsed)
  const stop = Promise.withResolvers<never>()
  stop.promise.catch(() => {})
  /** What the model wrote since it last used a tool. Only that is the file. */
  let text = ''
  line.listen(
    (method, { update, mcpToolCount }) => {
      if (method === '_x.ai/mcp_initialized' && mcpToolCount !== (bench?.tools.length ?? 0)) {
        stop.reject(new StepError('Grok Build could not reach the tools of this step. A firewall or an antivirus on this computer may block it.', true))
      }
      if (update?.sessionUpdate === 'agent_message_chunk' && update.content?.type === 'text') call.onText((text += update.content.text))
      if (update?.sessionUpdate === 'tool_call') {
        text = ''
        const tool = update._meta?.['x.ai/tool']
        // A tool that does not exist has no such note. The model only gets to hear that.
        if (tool && tool.namespace !== 'mcp' && !OWN.includes(tool.name)) {
          stop.reject(new StepError(`Grok Build used a tool that this app did not allow (${tool.name}), so the step was stopped.`))
        }
        // The model goes on after this. The answer that went over the limit is fine if it was the last one.
        if (meter.spent >= call.maxCostUsd) stop.reject(overLimit(call.maxCostUsd))
      }
      if (update?.sessionUpdate === 'response_completed') {
        const { input_tokens = 0, cache_read_input_tokens = 0, cache_creation_input_tokens = 0, output_tokens = 0 } = update.usage ?? {}
        meter.add({ input: input_tokens, cached: cache_read_input_tokens, written: cache_creation_input_tokens, output: output_tokens })
      }
      if (update?.sessionUpdate === 'retry_state' && update.type === 'retrying') {
        text = ''
        call.onText('')
        call.onNotice('No answer yet. Grok Build is trying again.')
      }
    },
    async (method, params) => {
      if (method !== 'session/request_permission') throw new Error('This app does not offer that.')
      // The rules of the step wait behind the server of this app, which only knows the tools of the step. Nothing else is allowed.
      const wanted = String(params.toolCall?.rawInput?.tool_name ?? '')
      const option = (params.options as { kind: string; optionId: string }[]).find((o) => o.kind === 'allow_once')
      if (option && wanted.startsWith(`${APP}__`) && meter.spent < call.maxCostUsd) return { outcome: { outcome: 'selected', optionId: option.optionId } }
      stop.reject(new StepError(`Grok Build wanted to do something that this app does not allow (${params.toolCall?.title ?? 'unknown'}), so the step was stopped.`))
      return { outcome: { outcome: 'cancelled' } }
    },
    stop.reject
  )
  const answer = async (): Promise<string> => {
    const { sessionId, models, configOptions = [] } = await line.ask('session/new', { cwd: line.folder, mcpServers: [], _meta: { systemPromptOverride: call.system } })
    if (models?.currentModelId !== call.model) throw new StepError(`Your Grok sign-in cannot use ${name}. Pick another model.`)
    const level = (configOptions as { id: string; currentValue: string }[]).find((o) => o.id === 'reasoning_effort')?.currentValue
    if (call.effort && level !== call.effort) throw new StepError(`Grok Build did not take the effort ${call.effort} for ${name}. Check this connection again on the Models screen.`)
    const { stopReason, _meta } = await line.ask('session/prompt', { sessionId, prompt: [{ type: 'text', text: call.prompt }] })
    if (_meta?.modelId && _meta.modelId !== call.model) {
      throw new StepError(`Grok did not give this step to ${name}, but to ${_meta.modelId}. The app does not go on with a model that you did not pick.`)
    }
    if (stopReason === 'refusal') throw declined(name)
    if (stopReason === 'max_tokens') throw cutOff(false, call.maxCostUsd)
    if (stopReason !== 'end_turn') throw new StepError(`Grok Build stopped before the answer was complete. Reason: ${stopReason}.`)
    return text
  }
  const done = await Promise.race([answer(), stop.promise])
  call.signal.throwIfAborted()
  return done
}

// The program

export const findGrok = (): string | null => findProgram('grok', [join(homedir(), '.grok', 'bin'), join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'npm')])

interface Line extends OpenLine {
  /** An empty folder to work in. */
  folder: string
  signedIn: boolean
  /** False when the server gave no list of models. Grok Build then goes on with an old one, as if nothing had happened. */
  answered: boolean
  /** The ways to sign in. */
  ways: string[]
  models: Listed[]
}

/** The environment for Grok Build. A key, an address or a setting in it would take the place of what the person picked. */
const environment = (home: string, dir: string, gate: Gate | null, page: boolean): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(GROK|XAI|OTEL|CURSOR)_/i.test(name))),
  GROK_HOME: join(dir, 'grok'),
  GROK_AUTH_PATH: join(home, AUTH),
  // It also looks for skills and rules in the home folder. Only the browser for the sign-in needs the real one.
  ...(page ? {} : { USERPROFILE: dir, HOME: dir }),
  GROK_DISABLE_AUTOUPDATER: '1',
  GROK_TELEMETRY_ENABLED: 'false',
  DISABLE_TELEMETRY: '1',
  // Nothing that the person has set up for other programs belongs to a step.
  ...Object.fromEntries(['CLAUDE', 'CURSOR'].flatMap((app) => ['AGENTS', 'HOOKS', 'MCPS', 'RULES', 'SKILLS'].map((what) => [`GROK_${app}_${what}_ENABLED`, 'false']))),
  ...(gate ? { AIWF_GATE: gate.token } : {})
})

/** Starts Grok Build, does something with it, and removes everything that it wrote except for the sign-in. */
async function visit<T>(home: string, signal: AbortSignal, work: (line: Line) => Promise<T>, { gate = null, model = '', args = [], page = false }: { gate?: Gate | null; model?: string; args?: string[]; page?: boolean } = {}): Promise<T> {
  const file = findGrok()
  if (!file) throw new StepError(MISSING)
  await mkdir(home, { recursive: true })
  const dir = await mkdtemp(join(tmpdir(), 'aiwf-'))
  const [own, folder] = [join(dir, 'grok'), join(dir, 'work')]
  let line: OpenLine | undefined
  let done = false
  try {
    await mkdir(own)
    const profile = join(dir, 'step.md')
    await Promise.all([writeFile(join(own, 'config.toml'), setup(gate, model)), writeFile(profile, PROFILE)])
    const ready = await inTurn(home, async () => {
      // Only now, because some computers delete empty temporary folders, and the wait for this turn can be long.
      await mkdir(folder)
      const program = startProgram(file, [...DENY, 'agent', '--no-leader', '--agent-profile', profile, ...args, 'stdio'], { cwd: folder, env: environment(home, dir, gate, page) }, signal)
      line = openLine(program, signal, { refused, ended })
      // This also renews the sign-in when it is old.
      const { authMethods = [], _meta } = await line.ask('initialize', { protocolVersion: 1, clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false } })
      const ways = (authMethods as { id: string }[]).map((m) => m.id)
      return { ...line, folder, ways, signedIn: ways.includes('cached_token'), answered: existsSync(join(own, 'models_cache.json')), models: _meta?.modelState?.availableModels ?? [] }
    })
    const result = await work(ready)
    done = true
    return result
  } finally {
    await line?.end(done)
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

// Errors

function refused({ message, data }: Failed): StepError {
  const said = String(data?.message ?? (typeof data === 'string' ? data : message)).replace(/^API error \(status \d+[^)]*\): /, '')
  const status = data?.http_status ?? Number(/^API error \(status (\d+)/.exec(String(data))?.[1] ?? 0)
  if (status === 401 || message === 'Authentication required') return new StepError(SIGN_IN)
  if (status === 402 || status === 403) return new StepError(`Your Grok account cannot do this. It said: ${said}`)
  if (status === 429) return new StepError(`Your Grok plan has reached its limit. It said: ${said}`)
  if (status) return explainStatus('Grok', status, said, '', '')
  if (/error sending request|connection|stream|network|timed out/i.test(said)) return lost('Grok')
  return new StepError(`Grok Build could not do this. It said: ${said}`)
}

function ended(errors: string, started: boolean): StepError {
  if (!started) return notStarted('Grok Build', errors)
  if (/unrecognized subcommand|unexpected argument/i.test(errors)) return new StepError(TOO_OLD)
  return new StepError(`Grok Build stopped unexpectedly. ${lastWords(errors)}`.trim())
}
