import { mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { StepError, type ProjectAccess, type StepCall } from '../engine/runner'
import { READING, inside, withReading } from '../gateway/reading'
import { refused } from '../gateway/workbench'
import type { Connection, Model } from '../shared/connection'
import { saveIfChanged } from '../store/files'
import { inTurn, lastWords, openLine, type Line as OpenLine } from '../system/line'
import { findProgram, startProgram } from '../system/programs'
import { declined, late, lost, notStarted } from './errors'
import type { Browser, Check, ModelAdapter } from './index'
import { Meter, cutOff, guessTokens, maxOutput, overLimit } from './prices'

// Runs the official Codex program that is installed on this computer. It gets a folder of its own, so nothing from the
// person's own Codex setup reaches a step. With a ChatGPT plan, the person signs in on OpenAI's page, and Codex keeps
// that sign-in there. This app never sees it.

const MISSING = 'Codex is not installed on this computer. Get it from developers.openai.com/codex/cli.'
const TOO_OLD = 'This app needs a newer Codex. Install it again the way you did the first time, then try again.'
const SIGN_IN = 'ChatGPT did not accept the sign-in. Sign in again on the Models screen, then try again.'
const SIGN_IN_MINUTES = 5

/** Everything that a step did not ask for is off: web search, plugins, helpers, memories, statistics and so on. */
const CONFIG = `approvals_reviewer = "user"
web_search = "disabled"
project_doc_max_bytes = 0
tool_output_token_limit = 100000
check_for_update_on_startup = false
allow_login_shell = false
include_permissions_instructions = false

[analytics]
enabled = false

[feedback]
enabled = false

[agents]
enabled = false

[history]
persistence = "none"

[skills]
include_instructions = false
bundled = { enabled = false }

[tools]
experimental_request_user_input = { enabled = false }

[windows]
allow_mxc = false

[shell_environment_policy]
ignore_default_excludes = false

[features]
unified_exec_tty = false
apps = false
plugins = false
remote_plugin = false
hooks = false
browser_use = false
browser_use_external = false
computer_use = false
in_app_browser = false
image_generation = false
goals = false
tool_suggest = false
view_image = false
sleep_tool = false
memories = false
shell_snapshot = false
workspace_dependencies = false
statsig_gates = false
skill_mcp_dependency_install = false
system_proxy_fallback = true
`
/** The settings of Codex. It keeps the sign-in of a person encrypted, and an API key only in its memory. */
const setup = (access?: Key): string =>
  [
    '# Written by AiWorkFlowOrchestrator. Changes are overwritten.',
    `cli_auth_credentials_store = "${access ? 'ephemeral' : 'auto'}"`,
    ...(access?.address ? [`openai_base_url = ${JSON.stringify(access.address)}`] : []),
    CONFIG
  ].join('\n')

/** From least to most. Codex has two more that hand parts of the work to helpers, which are off here. */
const EFFORTS = ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']
const PLANS = ['free', 'go', 'plus', 'pro', 'business', 'enterprise', 'edu']

/** An API key of the person, for steps that do not use a ChatGPT plan. */
export interface Key {
  key: string
  address?: string
}

/** A connection that uses the ChatGPT plan of the person. `home` is the folder where Codex keeps the sign-in. */
export function codexAdapter(connection: Connection, home: string): ModelAdapter {
  async function check(browser?: Browser): Promise<Check> {
    const signal = browser?.signal ?? AbortSignal.timeout(60_000)
    let line: Line | undefined
    let ended = false
    try {
      line = await enter(home, signal)
      if (browser) await signIn(line, browser)
      const account = await accountOf(line)
      if (!account) throw new StepError(SIGN_IN)
      const { data } = await line.ask('model/list', {})
      ended = true
      const plan = String(account.planType ?? '')
      return {
        account: PLANS.includes(plan) ? `ChatGPT ${plan[0]!.toUpperCase()}${plan.slice(1)} plan` : 'ChatGPT plan',
        // Some companies pay for what is used.
        billing: plan.includes('usage_based') ? 'usage' : 'plan',
        models: modelsFrom(data)
      }
    } catch (error) {
      throw signal.aborted && !browser ? late('ChatGPT') : error
    } finally {
      await line?.end(ended)
    }
  }
  return {
    check,
    run: (call) => runCodex(call, connection, home),
    async signOut() {
      let done = false
      if (findCodex()) {
        done = await enter(home, AbortSignal.timeout(20_000)).then(
          (line) => line.ask('account/logout').then(() => true, () => false).finally(() => line.end()),
          () => false
        )
      }
      // Files without the sign-in may stay, for example while a step still uses them.
      await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch((error) => {
        if (!done) throw error
      })
    }
  }
}

/** The ChatGPT account that Codex is signed in with, or null. Asks the server, because a sign-in can be taken back there. */
async function accountOf(line: Line): Promise<{ planType?: string } | null> {
  for (const refreshToken of [false, true]) {
    const { account } = await line.ask('account/read', { refreshToken })
    if (account?.type !== 'chatgpt') return null
    const problem = await line.ask('account/rateLimits/read', { excludeResetCreditDetails: true }).then(() => '', (error: Error) => error.message)
    if (/error sending request/i.test(problem)) throw lost('ChatGPT')
    if (!/failed: 401\b/.test(problem)) return account
  }
  return null
}

/** Opens OpenAI's own sign-in page and waits for the person. */
async function signIn(line: Line, browser: Browser): Promise<void> {
  const { loginId, authUrl } = await line.ask('account/login/start', { type: 'chatgpt' })
  const { hostname, protocol } = new URL(authUrl)
  if (protocol !== 'https:' && hostname !== '127.0.0.1') throw new Error('Codex sent an unsafe address for its sign-in page.')
  const done = line.next('account/login/completed', (p) => p.loginId === loginId)
  await browser.open(authUrl)
  let late: NodeJS.Timeout | undefined
  const limit = new Promise<never>((_, fail) => {
    late = setTimeout(() => fail(new Error(`Nobody signed in within ${SIGN_IN_MINUTES} minutes.`)), SIGN_IN_MINUTES * 60_000)
  })
  const { success, error } = await Promise.race([done, limit]).finally(() => clearTimeout(late))
  if (!success) throw new Error(`The sign-in did not work.${error ? ` It said: ${error}` : ''}`)
}

function modelsFrom(list: { model: string; displayName: string; hidden: boolean; supportedReasoningEfforts: { reasoningEffort: string }[]; defaultReasoningEffort: string }[]): Model[] {
  return list
    .filter((m) => !m.hidden)
    .map((m) => {
      const efforts = EFFORTS.filter((level) => m.supportedReasoningEfforts.some((e) => e.reasoningEffort === level))
      return {
        id: m.model,
        name: (m.displayName || m.model).replace(/^(GPT-[\d.]+)-/, '$1 '),
        efforts,
        ...(efforts.includes(m.defaultReasoningEffort) ? { defaultEffort: m.defaultReasoningEffort } : {}),
        tools: true
      }
    })
}

/** Does a step in Codex, with the sign-in in a folder or with an API key. */
export async function runCodex(call: StepCall, connection: Connection, access: string | Key): Promise<string> {
  const state = { acted: false }
  return call.request(async () => {
    try {
      return await once(call, connection, access, state)
    } catch (error) {
      // Starting over would do everything a second time, so the person decides about that.
      if (state.acted && error instanceof StepError && error.retry) throw new StepError(error.message)
      throw error
    }
  })
}

async function once(call: StepCall, connection: Connection, access: string | Key, state: { acted: boolean }): Promise<string> {
  const name = connection.models.find((m) => m.id === call.model)?.name ?? call.model
  // Only to stop a step that costs too much before it starts. Codex has no setting for the longest answer.
  maxOutput({ provider: 'openai', model: call.model, input: guessTokens(call.system + call.prompt), maxCostUsd: call.maxCostUsd, modelMax: 128_000 })
  const temp = typeof access === 'string' ? null : await mkdtemp(join(tmpdir(), 'aiwf-'))
  let line: Line | undefined
  let ended = false
  try {
    line = await enter(temp ?? (access as string), call.signal, typeof access === 'string' ? undefined : access)
    if (!line.signedIn) throw new StepError(SIGN_IN)
    const text = await work(line, call, connection, name, state)
    ended = true
    return text
  } finally {
    await line?.end(ended)
    if (temp) await rm(temp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

/** Gives the step to the model, and answers everything that Codex asks on the way. */
async function work(line: Line, call: StepCall, connection: Connection, name: string, state: { acted: boolean }): Promise<string> {
  const tools = call.tools && withReading(call.tools, call.onNotice)
  // Without the need to change anything, a model only gets the tools of this app, and nothing that Codex brings along.
  const project = tools?.project && (tools.project.edit || tools.project.run) ? tools.project : null
  const started = await startThread(line, {
    model: call.model,
    cwd: project?.folder ?? line.home,
    ephemeral: true,
    dynamicTools: (tools?.tools ?? []).map((t) => ({ type: 'function', name: t.name, description: t.description, inputSchema: t.input })),
    ...(project
      ? {
          approvalPolicy: 'untrusted',
          approvalsReviewer: 'user',
          // Codex trusts a folder by itself when more is allowed at this point. Then the settings and rules in the folder
          // could start programs, and allow commands that nobody is asked about.
          sandbox: 'read-only',
          config: { 'features.shell_tool': project.run !== null, projects: { [project.folder]: { trust_level: 'untrusted' } } },
          developerInstructions: `${call.system}\n\n${inFolder(project)}`
        }
      : // As its base instructions, Codex would send them twice when there are no tools.
        { isolatedDynamicTools: true, environments: [], baseInstructions: '', developerInstructions: call.system })
  })
  // An older Codex would leave these out and go on, with tools that nobody checks.
  if (project ? started.approvalPolicy !== 'untrusted' || started.approvalsReviewer !== 'user' : !started.isolatedDynamicTools) throw new StepError(TOO_OLD)
  if (started.model !== call.model) throw switched(name, started.model)

  const meter = new Meter('openai', call.model, call.onUsed)
  const turn = Promise.withResolvers<{ id: string; status: string; error?: Failure }>()
  turn.promise.catch(() => {})
  let seen = { inputTokens: 0, cachedInputTokens: 0, cacheWriteInputTokens: 0, outputTokens: 0 }
  /** What the model wrote since it last used a tool. Only that is the file. */
  let parts: { id: string; text: string; aside: boolean }[] = []
  const written = (): string => {
    const last = parts.filter((p) => !p.aside)
    return (last.length ? last : parts).map((p) => p.text).join('')
  }
  const edits = new Map<string, FileChange[]>()
  const allowed = new Set<string>()
  /** Whether the model goes on although the limit is reached. The answer that went over it is fine if it was the last one. */
  const tooMuch = (): boolean => {
    if (meter.spent < call.maxCostUsd) return false
    turn.reject(overLimit(call.maxCostUsd))
    return true
  }

  line.listen(
    (method, p) => {
      if (method === 'item/started') {
        const { item } = p
        if (item.type !== 'userMessage' && tooMuch()) return
        if (item.type === 'agentMessage') {
          if (!item.delivery) parts.push({ id: item.id, text: '', aside: item.phase === 'commentary' })
        } else if (!SILENT.includes(item.type)) parts = []
        if (item.type === 'fileChange') edits.set(item.id, item.changes)
      }
      if (method === 'item/agentMessage/delta') {
        const part = parts.find((x) => x.id === p.itemId)
        if (part) part.text += p.delta
        if (part && !part.aside) call.onText(written())
      }
      if (method === 'item/completed') {
        const { item } = p
        const part = parts.find((x) => x.id === item.id)
        if (part) part.text = item.text
        if (item.type !== 'commandExecution' && item.type !== 'fileChange') return
        if (!allowed.has(item.id) && item.status === 'completed') {
          turn.reject(new StepError('Codex did something without asking this app first, so the step was stopped.'))
        }
        void project?.ended(item.id, item.status === 'completed' && !item.exitCode).catch(turn.reject)
      }
      if (method === 'thread/tokenUsage/updated') {
        const { total } = p.tokenUsage as { total: typeof seen }
        const [input, cached, written, output] = (['inputTokens', 'cachedInputTokens', 'cacheWriteInputTokens', 'outputTokens'] as const).map((k) => (total[k] ?? 0) - seen[k])
        if (input || output) meter.add({ input: input! - cached! - written!, cached: cached!, written: written!, output: output! })
        seen = { ...seen, ...total }
        // After a tool, the model goes on. After a text, it may be done.
        if (parts.every((part) => part.aside)) tooMuch()
      }
      if (method === 'model/rerouted') turn.reject(switched(name, p.toModel))
      if (method === 'error' && p.willRetry) {
        const { message, additionalDetails, codexErrorInfo } = p.error
        const why = `${message} ${additionalDetails}`
        // The same request would be blocked and paid for again and again.
        if (why.includes('content_filter')) return turn.reject(declined(name))
        const { status } = kindOf(codexErrorInfo)
        if (status && status >= 400 && status < 500 && status !== 429) {
          return turn.reject(explain({ message: additionalDetails, codexErrorInfo }, name, connection, call.maxCostUsd))
        }
        // It waits for as long as it takes. That is only good for a step that would have to start over otherwise.
        if (why.includes('waiting for network') && !state.acted) return turn.reject(lost('OpenAI'))
        parts = []
        call.onText('')
        call.onNotice('No answer yet. Codex is trying again.')
      }
      if (method === 'turn/completed') turn.resolve(p.turn)
    },
    async (method, p) => {
      if (tooMuch()) throw new Error('This step reached its limit.')
      if (method === 'item/tool/call' && tools) {
        if (!READING.includes(p.tool)) state.acted = true
        const { text, failed } = await tools.call(p.tool, p.arguments ?? {})
        return { contentItems: [{ type: 'inputText', text }], success: !failed }
      }
      const kind = method === 'item/fileChange/requestApproval' ? 'edit' : method === 'item/commandExecution/requestApproval' ? 'run' : null
      if (!kind || !project) throw new Error('This app does not offer that.')
      const answer = await (kind === 'edit' ? mayEdit(project, p.itemId, edits.get(p.itemId) ?? [], call) : mayRun(project, p, call))
      if (answer === true) {
        state.acted = true
        allowed.add(p.itemId)
        return { decision: 'accept' }
      }
      // Codex only tells the model that this was refused. The reason goes along as a message.
      await line
        .ask('turn/steer', { threadId: p.threadId, expectedTurnId: p.turnId, input: [{ type: 'text', text: answer, text_elements: [] }] })
        .catch(() => {})
      return { decision: 'decline' }
    },
    turn.reject
  )
  await line.ask('turn/start', {
    threadId: started.thread.id,
    input: [{ type: 'text', text: call.prompt, text_elements: [] }],
    ...(call.effort ? { effort: call.effort } : {}),
    // Whatever was allowed has to work. With less, Codex would also copy itself (400 MB) before it changes the first file.
    ...(project ? { sandboxPolicy: { type: 'dangerFullAccess' } } : {})
  })
  const { status, error } = await turn.promise
  call.signal.throwIfAborted()
  if (status !== 'completed') throw explain(error, name, connection, call.maxCostUsd)
  return written()
}

/** Right after a sign-in, Codex reads its settings once more. If that is still going on, it wants to be asked again. */
async function startThread(line: Line, params: object): Promise<any> {
  for (let left = 5; ; left--) {
    try {
      return await line.ask('thread/start', params)
    } catch (error) {
      if (!left || !/retry starting the thread/.test((error as Error).message)) throw error
    }
  }
}

/** Things that happen while a model writes, and that do not end its answer. */
const SILENT = ['userMessage', 'reasoning', 'plan', 'contextCompaction']

const switched = (from: string, to: string): StepError =>
  new StepError(`OpenAI did not give this step to ${from}, but to ${to}. The app does not go on with a model that you did not pick. Change the instructions or pick another model.`)

// The project folder

/** Codex has its own instructions for working with code. These say what is different here. */
const inFolder = ({ edit, run }: ProjectAccess): string =>
  [
    '# The project folder',
    `- Look around with ${READING.join(', ')}. They answer at once.`,
    edit ? '- Change files with apply_patch.' : '- Do not change files. Every change is refused.',
    run
      ? `- Run commands only for what the other tools cannot do, such as a build or the tests.${run === 'ask' ? ' The person has to look at each one first.' : ''}`
      : '- You cannot run commands in this step.',
    '- Nobody reads what you write on the way, and nobody can answer a question. Only your last message counts.'
  ].join('\n')

interface FileChange {
  path: string
  kind: { type: 'add' | 'delete' | 'update'; move_path?: string | null }
  diff: string
}

const REFUSED = 'This step is not allowed to do that.'

/** Asks whether files may be changed. Returns true, or what the model gets to hear. */
async function mayEdit(project: ProjectAccess, id: string, changes: FileChange[], call: StepCall): Promise<true | string> {
  if (!project.edit || !changes.length) return REFUSED
  const fields: { label: string; value: string }[] = []
  for (const { path, kind, diff } of changes) {
    const names: string[] = []
    for (const one of [path, kind.move_path]) {
      if (!one) continue
      const name = await inside(project.folder, one)
      if (!name || /^\.git(\/|$)/i.test(name)) return `Nothing was changed, because ${one} is not a file of the project folder.`
      names.push(name)
    }
    fields.push({ label: 'File', value: names[0]! })
    if (names[1]) fields.push({ label: 'New name', value: names[1] })
    // Codex repeats the new name below the changes.
    const changes = diff.replace(/\n\nMoved to: .*$/, '')
    if (kind.type === 'delete') fields.push({ label: 'What happens', value: 'The file is deleted.' })
    else if (changes) fields.push({ label: kind.type === 'add' ? 'New content' : 'Changes', value: changes })
  }
  const decision = await project.permit({ kind: 'edit', id, fields })
  if (!decision.allow) return refused(decision.reason).text
  call.onNotice(`Editing ${fields.filter((f) => f.label === 'File').map((f) => f.value).join(', ')}`)
  return true
}

/** Asks whether a command may run. Returns true, or what the model gets to hear. */
async function mayRun(
  project: ProjectAccess,
  { itemId, kind, command, cwd, reason }: { itemId: string; kind?: string; command?: string; cwd?: string; reason?: string },
  call: StepCall
): Promise<true | string> {
  if (!project.run || !command || (kind && kind !== 'command')) return REFUSED
  const text = inShell(command)
  const away = cwd && relative(project.folder, cwd)
  const decision = await project.permit({
    kind: 'run',
    id: itemId,
    command: text,
    fields: [
      { label: 'Command', value: text },
      ...(away ? [{ label: 'Folder', value: isAbsolute(away) || away.startsWith('..') ? cwd : away }] : []),
      ...(reason ? [{ label: 'What for', value: reason }] : [])
    ]
  })
  if (!decision.allow) return refused(decision.reason).text
  await call.onCommand(text)
  call.onNotice(`Running ${text.split('\n')[0]!.slice(0, 200)}`)
  return true
}

/** Codex puts the shell in front of each command, with quotes around everything. People only need to see the command itself. */
export function inShell(line: string): string {
  const word = /(?:'[^']*'|"(?:\\[^]|[^"\\])*"|\\[^]|[^\s'"\\])+/g
  const words = (line.match(word) ?? []).map((text) =>
    text.replace(/'([^']*)'|"((?:\\[^]|[^"\\])*)"|\\([^])/g, (_, plain?: string, quoted?: string, one?: string) => plain ?? quoted?.replace(/\\([$`"\\\n])/g, '$1') ?? one!)
  )
  if (line.replace(word, '').trim()) return line
  const [program = ''] = words
  if (/(^|[\\/])(powershell|pwsh)(\.exe)?$/i.test(program)) return words.at(-2) === '-Command' ? words.at(-1)! : line
  // On a Mac. More words after the command would be its arguments.
  return /^(\/usr)?\/bin\/(zsh|bash|sh)$/.test(program) && words.length === 3 && /^-l?c$/.test(words[1]!) ? words[2]! : line
}

// Errors

interface Failure {
  message?: string
  codexErrorInfo?: string | Record<string, { httpStatusCode?: number | null }> | null
}

function kindOf(info: Failure['codexErrorInfo']): { kind: string; status?: number | null } {
  if (!info || typeof info === 'string') return { kind: info || 'other' }
  const [kind = 'other', more] = Object.entries(info)[0] ?? []
  return { kind, status: more?.httpStatusCode }
}

function explain(failure: Failure | undefined, model: string, { name, signIn }: Connection, maxCostUsd: number): StepError {
  const { kind, status } = kindOf(failure?.codexErrorInfo)
  const message = plainMessage(failure?.message ?? '')
  const said = message && ` It said: ${message}`
  const plan = signIn === 'plan'
  if (kind === 'unauthorized' || status === 401) {
    if (!plan) return new StepError(`${name} did not accept the API key. Check it on the Models screen.`)
    // Two programs renewed the sign-in in the same moment. The other one has the new one, so trying again helps.
    return new StepError(SIGN_IN, /already used/i.test(said))
  }
  if (kind === 'usageLimitExceeded') return new StepError(`${plan ? 'Your ChatGPT plan' : name} has reached its limit.${said}`)
  if (/SpendLimitExceeded$/.test(kind)) return new StepError(`A spending limit of your OpenAI account was reached.${said}`)
  if (kind === 'modelNotFound') return new StepError(`${plan ? 'Your ChatGPT sign-in cannot use' : `${name} has no model called`} ${model}. Pick another model.`)
  if (kind === 'contextWindowExceeded') return new StepError(`This was more than ${model} can read at once. Give the step fewer files, or split it in two.`)
  if (/^(cyber|bio|misalignment)Policy/.test(kind)) return declined(model)
  if (message.endsWith('reason: max_output_tokens')) return cutOff(false, maxCostUsd)
  // Without a number, the request never got an answer. From 500 on, the service has a problem. Both can pass.
  const connection = /^(httpConnectionFailed|responseStream|responseTooManyFailedAttempts)/.test(kind) && (!status || status >= 500 || status === 429)
  const passing = connection || message.startsWith('stream disconnected') || ['serverOverloaded', 'internalServerError', 'rateLimitExceeded'].includes(kind)
  return new StepError(`Codex could not finish.${said || ' It gave no reason.'}`, passing)
}

/** Sometimes Codex passes on the whole answer of the server, with the message somewhere in it. */
function plainMessage(text: string): string {
  try {
    return String(JSON.parse(text).error.message)
  } catch {
    return text
  }
}

// The program

export const findCodex = (): string | null =>
  findProgram('codex', [
    join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'Programs', 'OpenAI', 'Codex', 'bin'),
    join(process.env.APPDATA ?? join(homedir(), 'AppData', 'Roaming'), 'npm')
  ])

/** The environment for Codex. A key or an address in it would take the place of the sign-in that the person picked. */
const cleanEnvironment = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(OPENAI|CODEX)_/i.test(name) || name.toUpperCase() === 'CODEX_CA_CERTIFICATE'))

/** A running Codex. `home` is the folder that it works with. */
interface Line extends OpenLine {
  home: string
  signedIn: boolean
}

async function talk(home: string, signal: AbortSignal): Promise<Line> {
  const file = findCodex()
  if (!file) throw new StepError(MISSING)
  const program = startProgram(file, ['app-server'], { cwd: home, env: { ...cleanEnvironment(), CODEX_HOME: home } }, signal)
  const line = openLine(program, signal, { refused: ({ message }) => new StepError(`Codex could not do this. It said: ${message}`), ended: unexpectedEnd })
  try {
    const clientInfo = { name: 'aiworkflow_orchestrator', title: 'AiWorkFlowOrchestrator', version: '1' }
    await line.ask('initialize', { clientInfo, capabilities: { experimentalApi: true, requestAttestation: false } })
    line.tell('initialized', {})
    return { ...line, home, signedIn: false }
  } catch (error) {
    await line.end(false)
    throw error
  }
}

/** Starts Codex and signs it in. */
const enter = (home: string, signal: AbortSignal, access?: Key): Promise<Line> =>
  inTurn(home, async () => {
    await saveIfChanged(join(home, 'config.toml'), setup(access))
    const line = await talk(home, signal)
    try {
      if (access) await line.ask('account/login/start', { type: 'apiKey', apiKey: access.key })
      // This also renews the sign-in when it is old. The answer holds no secret.
      const { authMethod } = await line.ask('getAuthStatus', { includeToken: false, refreshToken: false })
      return Object.assign(line, { signedIn: access !== undefined || authMethod === 'chatgpt' })
    } catch (error) {
      await line.end(false)
      throw error
    }
  })

function unexpectedEnd(errors: string, started: boolean): StepError {
  if (!started) return notStarted('Codex', errors)
  if (/unrecognized subcommand|unexpected argument/i.test(errors)) return new StepError(TOO_OLD)
  return new StepError(`Codex stopped unexpectedly. ${lastWords(errors)}`.trim())
}
