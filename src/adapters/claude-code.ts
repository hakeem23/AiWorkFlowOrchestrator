import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { isAbsolute, join, relative } from 'node:path'
import { StepError, type ProjectAccess, type StepCall, type ToolDef, type ToolResult, type Workbench } from '../engine/runner'
import { SENDING } from '../gateway/project'
import { serve, type Gate } from '../gateway/server'
import { fieldsOf, refused } from '../gateway/workbench'
import { DEFAULT_ADDRESS, type Connection, type Model } from '../shared/connection'
import { findProgram, startProgram } from '../system/programs'
import { declined, notStarted } from './errors'
import type { Check, ModelAdapter } from './index'
import { Meter, cutOff, guessTokens, maxOutput, overLimit } from './prices'

// Runs the official Claude Code program that is installed on this computer, with the sign-in it already has.
// This app never sees that sign-in. Steps that work in a project folder run in it with every model that can.

/** Keeps the person's own Claude Code setup out of a step. Tested in tests/adapters.test.ts. */
const ISOLATED = [
  '--setting-sources', '', // no personal or project settings
  '--strict-mcp-config',
  '--disable-slash-commands',
  '--no-session-persistence'
]
const WITHOUT_TOOLS = [
  '--safe-mode', // no CLAUDE.md files, skills, plugins, hooks, agents or MCP servers
  ...ISOLATED,
  '--tools', '',
  '--disallowedTools', 'mcp__*'
]
const JSON_EVENTS = ['-p', '--output-format', 'stream-json', '--verbose']

const SIGN_IN = 'Claude Code is not signed in. Open a terminal, run "claude auth login", then try again.'

/** Used only if Claude Code cannot say which models it has. */
const USUAL_MODELS: Model[] = [
  ['claude-fable-5-2', 'Claude Fable 5.2'],
  ['claude-opus-5-6', 'Claude Opus 5.6'],
  ['claude-sonnet-5-6', 'Claude Sonnet 5.6'],
  ['claude-haiku-5-5', 'Claude Haiku 5.5']
].map(([id, name]) => ({ id: id!, name: name!, efforts: ['low', 'medium', 'high', 'xhigh', 'max'], tools: true }))

export function claudeCodeAdapter(connection: Connection): ModelAdapter {
  async function check(): Promise<Check> {
    const [status, models] = await Promise.all([signInStatus(), listModels().catch(() => USUAL_MODELS)])
    if (!status.loggedIn) throw new StepError(SIGN_IN)
    const plan = String(status.subscriptionType ?? '')
    if (plan) return { account: `Claude ${plan[0]!.toUpperCase()}${plan.slice(1)} plan`, billing: 'plan', models }
    // A token made with "claude setup-token" also belongs to a plan, but does not say which one.
    if (status.authMethod === 'oauth_token') return { account: 'Claude plan', billing: 'plan', models }
    return { account: 'Claude Console account', billing: 'usage', models }
  }
  return { run: (call) => runClaudeCode(call, connection), check }
}

/** Does a step in Claude Code. `server` is only given for connections that do not use the sign-in of Claude Code. */
export async function runClaudeCode(call: StepCall, connection: Connection, server?: { address?: string; key: string }): Promise<string> {
  const state = { acted: false }
  return call.request(async () => {
    try {
      return await once(call, connection, server, state)
    } catch (error) {
      // Starting over would do everything a second time, so the person decides about that.
      if (state.acted && error instanceof StepError && error.retry) throw new StepError(error.message)
      throw error
    }
  })
}

async function once(call: StepCall, connection: Connection, server: { address?: string; key: string } | undefined, state: { acted: boolean }): Promise<string> {
  const { provider } = connection
  const model = connection.models.find((m) => m.id === call.model)
  const name = model?.name ?? call.model
  const project = call.tools?.project ?? null
  const limit = maxOutput({
    provider,
    model: call.model,
    input: guessTokens(call.system + call.prompt),
    maxCostUsd: call.maxCostUsd,
    modelMax: model?.maxOutput ?? 128_000
  })
  const meter = new Meter(provider, call.model, call.onUsed)
  const dir = await mkdtemp(join(tmpdir(), 'aiwf-'))
  let gate: Gate | undefined
  try {
    const system = join(dir, 'system.md')
    await writeFile(system, call.system)
    gate = call.tools ? await serve(withApproval(call.tools, state)) : undefined
    const route = routeOf(call, connection, server, join(dir, 'config'))
    const args = [
      ...JSON_EVENTS, '--include-partial-messages',
      ...(call.tools && gate ? await toolSettings(call.tools, gate, dir) : WITHOUT_TOOLS),
      '--model', call.model,
      ...route.args,
      // In a project folder, Claude Code's own instructions for working with code stay in place.
      project ? '--append-system-prompt-file' : '--system-prompt-file', system
    ]
    const env = {
      ...(limit.byCost ? { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(limit.tokens) } : {}),
      ...(gate ? { ...WITH_TOOLS, AIWF_GATE: gate.token } : {}),
      ...route.env
    }
    const program = start(args, project?.folder ?? dir, env, call.signal)
    program.child.stdin!.end(call.prompt)

    // A long answer can arrive as several messages, and the "result" event only holds the last one.
    // So the text is put together here from the pieces.
    let finished = ''
    let current = ''
    let stop = ''
    let failure = ''
    let usage: Record<string, number | null> = {}
    let result: any
    let ended = false
    try {
      for await (const e of program.events) {
        if (e.type === 'system' && e.subtype === 'init') checkTools(e, call.tools)
        if (e.type === 'system' && e.subtype === 'api_retry') {
          current = ''
          call.onText(finished)
          call.onNotice(`No answer yet. Claude Code is trying again, ${e.attempt} of ${e.max_retries}.`)
        }
        if (e.type === 'stream_event') {
          const { event } = e
          if (event.type === 'message_start') {
            current = stop = ''
            usage = event.message.usage ?? {}
          }
          if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
            current += event.delta.text
            call.onText(finished + current)
          }
          if (event.type === 'message_delta') {
            stop = event.delta.stop_reason ?? stop
            usage = { ...usage, ...event.usage }
          }
          if (event.type === 'message_stop') {
            // What a model says before it uses a tool is not part of the file. Only its last message is.
            if (stop === 'tool_use') finished = ''
            // A connection that broke halfway also ends here, but without a reason. Then the answer starts over.
            else if (stop) finished += current
            current = ''
            if (stop) {
              meter.add({
                input: usage.input_tokens ?? 0,
                cached: usage.cache_read_input_tokens ?? 0,
                written: usage.cache_creation_input_tokens ?? 0,
                output: usage.output_tokens ?? 0
              })
            }
            // Claude Code does not know the prices of other providers, so their limit is watched here.
            if (provider !== 'claude' && stop === 'tool_use' && meter.spent >= call.maxCostUsd) throw overLimit(call.maxCostUsd)
          }
          // Claude Code would go on by itself after both of these. Here the person decides.
          if (stop === 'refusal') throw declined(name)
          if (stop === 'max_tokens' && limit.byCost) throw cutOff(true, call.maxCostUsd)
        }
        if (e.type === 'assistant' && e.error) failure = e.error
        for (const part of Array.isArray(e.message?.content) ? e.message.content : []) {
          if (e.type === 'assistant' && part.type === 'tool_use') {
            state.acted = true
            if (part.name === 'Bash') await call.onCommand(String(part.input?.command ?? ''))
            const notice = project && noticeOf(part.name, part.input ?? {}, project.folder)
            if (notice) call.onNotice(notice)
          }
          if (e.type === 'user' && part.type === 'tool_result') await project?.ended(part.tool_use_id, !part.is_error)
        }
        if (e.type === 'result') result = e
      }
      ended = true
    } finally {
      await program.end(ended)
    }
    call.signal.throwIfAborted()
    if (!result) throw program.started() ? unexpectedEnd(program.errors()) : notStarted('Claude Code', program.errors())
    if (provider === 'claude' && typeof result.total_cost_usd === 'number') meter.settle(result.total_cost_usd)
    const complete = result.subtype === 'error_max_budget_usd' && stop === 'end_turn'
    if (result.is_error && !complete) throw explain(result, failure, name, call.maxCostUsd, server ? connection.name : '', state.acted)
    return finished
  } finally {
    await gate?.close()
    await rm(dir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

// Tools

/** A tool can wait for the person for a long time, so every time limit is switched off. The step has its own. */
const WITH_TOOLS = {
  MCP_TOOL_TIMEOUT: '604800000',
  CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: '0',
  CLAUDE_CODE_MCP_AUTO_BACKGROUND_MS: '0',
  // This app already cuts long answers.
  MAX_MCP_OUTPUT_TOKENS: '100000',
  // All tools of a step are known from the start. There are only a few.
  ENABLE_TOOL_SEARCH: 'false',
  // Keys stay out of the commands that a model runs. Claude Code then also asks before every edit. The app answers that
  // by itself when the step may edit.
  CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: '1',
  CLAUDE_CODE_MAX_RETRIES: '8'
}
const APPROVE = 'approve'
const READING = ['Read', 'Glob', 'Grep']
const EDITING = ['Edit', 'Write']
const EDITORS = [...EDITING, 'MultiEdit', 'NotebookEdit']

const builtIn = (project: ProjectAccess | null): string[] =>
  project ? [...READING, ...(project.edit ? EDITING : []), ...(project.run ? ['Bash'] : [])] : []

/** Everything Claude Code asks about ends up at this app, where the rules of the step are. */
async function toolSettings({ project }: Workbench, gate: Gate, dir: string): Promise<string[]> {
  const servers = join(dir, 'mcp.json')
  const settings = join(dir, 'settings.json')
  // The token itself is only in the environment, not in the file.
  const app = { type: 'http', url: gate.address, headers: { Authorization: 'Bearer ${AIWF_GATE}' }, alwaysLoad: true }
  await writeFile(servers, JSON.stringify({ mcpServers: { app } }))
  // Claude Code runs commands that only read without asking. These always have to come by here, even if it counts one as that.
  await writeFile(settings, JSON.stringify({ permissions: { ask: SENDING.flatMap((c) => [`Bash(${c})`, `Bash(${c} *)`]) } }))
  return [
    '--restricted', // files only inside the folder, and nothing from the person's own setup
    ...ISOLATED,
    '--mcp-config', servers,
    '--settings', settings,
    '--permission-prompt-tool', `mcp__app__${APPROVE}`,
    '--permission-mode', 'manual',
    '--tools', builtIn(project).join(','),
    '--allowedTools', 'mcp__app'
  ]
}

/** The tools of a step, plus the one that Claude Code uses to ask for permission. The model does not see that one. */
function withApproval(bench: Workbench, state: { acted: boolean }): { tools: ToolDef[]; call(name: string, input: unknown): Promise<ToolResult> } {
  const definition: ToolDef = { name: APPROVE, description: 'Asks the person.', input: { type: 'object', properties: {} } }
  return {
    tools: [...bench.tools, definition],
    call(name, input) {
      state.acted = true
      return name === APPROVE ? approve(bench.project, input as { tool_name?: string; input?: Record<string, unknown>; tool_use_id?: string }) : bench.call(name, input)
    }
  }
}

async function approve(
  project: ProjectAccess | null,
  { tool_name = '', input = {}, tool_use_id = '' }: { tool_name?: string; input?: Record<string, unknown>; tool_use_id?: string }
): Promise<ToolResult> {
  const kind = tool_name === 'Bash' ? 'run' : EDITORS.includes(tool_name) ? 'edit' : null
  const answer = (data: object): ToolResult => ({ text: JSON.stringify(data), failed: false })
  if (!project || !kind || !project[kind]) return answer({ behavior: 'deny', message: 'This step is not allowed to do that.' })
  const decision = await project.permit({ kind, id: tool_use_id, command: String(input.command ?? ''), fields: actionFields(input, project.folder) })
  return answer(decision.allow ? { behavior: 'allow', updatedInput: input } : { behavior: 'deny', message: refused(decision.reason).text })
}

const LABELS: Record<string, string> = {
  file_path: 'File', notebook_path: 'File', content: 'New content', old_string: 'Replace this', new_string: 'With this', command: 'Command', description: 'What for'
}

/** What the person sees before a file is changed or a command runs. */
function actionFields(input: Record<string, unknown>, folder: string): { label: string; value: string }[] {
  const names = Object.keys(input)
  return fieldsOf(input).map(({ label, value }, i) => {
    const name = names[i]!
    return { label: LABELS[name] ?? label, value: name.endsWith('_path') ? inside(folder, value) : value }
  })
}

function inside(folder: string, path: string): string {
  const short = isAbsolute(path) ? relative(folder, path) : path
  return !short || short.startsWith('..') ? path : short
}

function noticeOf(tool: string, input: Record<string, unknown>, folder: string): string {
  const file = inside(folder, String(input.file_path ?? input.notebook_path ?? ''))
  if (tool === 'Read') return `Reading ${file}`
  if (EDITORS.includes(tool)) return `Editing ${file}`
  if (tool === 'Glob' || tool === 'Grep') return `Searching for ${String(input.pattern ?? '')}`
  return tool === 'Bash' ? `Running ${String(input.command ?? '').split('\n')[0]!.slice(0, 200)}` : ''
}

/** Stops if anything is there that this app did not allow, or if its own tools are missing. */
function checkTools(init: { tools?: string[]; mcp_servers?: { name: string; status: string }[] }, bench: Workbench | null): void {
  const allowed = bench ? [...builtIn(bench.project), ...bench.tools.map((t) => `mcp__app__${t.name}`), `mcp__app__${APPROVE}`] : []
  const extra = init.tools?.filter((t) => !allowed.includes(t)) ?? []
  if (extra.length) throw new StepError(`Claude Code loaded tools that this app did not allow (${extra.slice(0, 3).join(', ')}), so the step was stopped.`)
  if (!bench) return
  if (init.mcp_servers?.some((s) => s.name === 'app' && s.status !== 'connected')) {
    throw new StepError('Claude Code could not reach the tools of this step. A firewall or an antivirus on this computer may block it.', true)
  }
}

// Models

/** How Claude Code reaches the model of a connection. */
function routeOf(
  { model, effort, maxCostUsd }: StepCall,
  { provider }: Connection,
  server: { address?: string; key: string } | undefined,
  config: string
): { args: string[]; env: Record<string, string> } {
  const budget = ['--max-budget-usd', String(maxCostUsd)]
  if (!server) return { args: [...(effort ? ['--effort', effort] : []), ...budget], env: {} }
  // A folder of its own, so that the person's sign-in is never used for this.
  const own = { CLAUDE_CONFIG_DIR: config, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' }
  if (provider === 'claude') {
    return {
      args: [...(effort ? ['--effort', effort] : []), ...budget],
      env: { ...own, ANTHROPIC_API_KEY: server.key, ...(server.address ? { ANTHROPIC_BASE_URL: server.address } : {}) }
    }
  }
  // This is how DeepSeek, Qwen and Ollama document it.
  const env = {
    ...own,
    ANTHROPIC_BASE_URL: server.address ?? DEFAULT_ADDRESS,
    ANTHROPIC_AUTH_TOKEN: server.key || 'ollama',
    ANTHROPIC_API_KEY: '',
    ANTHROPIC_MODEL: model,
    ANTHROPIC_DEFAULT_OPUS_MODEL: model,
    ANTHROPIC_DEFAULT_SONNET_MODEL: model,
    ANTHROPIC_DEFAULT_HAIKU_MODEL: model,
    CLAUDE_CODE_SUBAGENT_MODEL: model
  }
  if (effort && effort !== 'on' && effort !== 'off') return { args: ['--effort', effort], env }
  return { args: [], env: { ...env, CLAUDE_CODE_EFFORT_LEVEL: 'unset', ...(effort === 'on' ? {} : { MAX_THINKING_TOKENS: '0' }) } }
}

function explain(result: any, failure: string, model: string, maxCostUsd: number, connection: string, acted: boolean): StepError {
  if (result.subtype === 'error_max_budget_usd') return acted ? overLimit(maxCostUsd) : cutOff(true, maxCostUsd)
  if (failure === 'authentication_failed') return new StepError(connection ? `${connection} did not accept the API key. Check it on the Models screen.` : SIGN_IN)
  if (failure === 'model_not_found') {
    return new StepError(connection ? `${connection} has no model called ${model}. Pick another model.` : `Your Claude sign-in cannot use ${model}. Pick another model.`)
  }
  if (failure === 'max_output_tokens') return cutOff(false, maxCostUsd)
  const said = String(result.result || result.errors?.join(' ') || 'It gave no reason.')
  // No status means the request never got an answer. 5xx means the service has a problem. Both can pass.
  const status = result.api_error_status
  const passing = failure !== 'rate_limit' && result.terminal_reason === 'api_error' && (status == null || status >= 500)
  return new StepError(`Claude Code could not finish. It said: ${said}`, passing)
}

function unexpectedEnd(errors: string): StepError {
  if (/unknown option/i.test(errors)) {
    return new StepError('This app needs a newer Claude Code. Run "claude update" in a terminal, then try again.')
  }
  return new StepError(`Claude Code stopped unexpectedly. ${errors.trim().slice(-300)}`.trim())
}

async function signInStatus(): Promise<any> {
  const { child, end } = start(['auth', 'status'], homedir(), {}, AbortSignal.timeout(20_000))
  let out = ''
  for await (const part of child.stdout!) out += part
  await end()
  try {
    return JSON.parse(out)
  } catch {
    throw new StepError('Claude Code did not say whether it is signed in. Run "claude update" in a terminal, then try again.')
  }
}

/** Asks Claude Code which models this sign-in can use. Sends nothing to a model. */
async function listModels(): Promise<Model[]> {
  const args = [...JSON_EVENTS, '--input-format', 'stream-json', ...WITHOUT_TOOLS]
  const { child, events, end } = start(args, homedir(), {}, AbortSignal.timeout(20_000))
  child.stdin!.write(JSON.stringify({ type: 'control_request', request_id: '1', request: { subtype: 'initialize' } }) + '\n')
  try {
    for await (const e of events) {
      if (e.type !== 'control_response') continue
      const models = new Map<string, Model>()
      for (const m of e.response.response.models) {
        const id: string = m.resolvedModel ?? m.value
        if (m.value === 'default' || models.has(id)) continue
        models.set(id, { id, name: modelName(id) ?? `Claude ${m.displayName}`, efforts: m.supportedEffortLevels ?? [], tools: true })
      }
      if (models.size) return [...models.values()]
    }
  } finally {
    await end()
  }
  return USUAL_MODELS
}

/** "claude-opus-5-6" becomes "Claude Opus 5.6". Claude Code itself sometimes only says "Opus". */
function modelName(id: string): string | null {
  const [, family, major, minor] = /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/.exec(id) ?? []
  return family ? `Claude ${family[0]!.toUpperCase()}${family.slice(1)} ${minor ? `${major}.${minor}` : major}` : null
}

export const findClaudeCode = (): string | null => findProgram('claude', [join(homedir(), '.local', 'bin')])

const KEPT = ['CLAUDE_CONFIG_DIR', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_GIT_BASH_PATH']

/** The environment for Claude Code. An API key in it would bill the API instead of the plan, so keys are taken out. */
function cleanEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(([name]) => !/^(ANTHROPIC|CLAUDE)/i.test(name) || KEPT.includes(name.toUpperCase()))
  )
}

function start(args: string[], cwd: string, env: Record<string, string>, signal: AbortSignal) {
  const program = findClaudeCode()
  if (!program) throw new StepError('Claude Code is not installed on this computer. Get it from claude.com/claude-code.')
  const variables = { ...cleanEnvironment(), CLAUDE_CODE_MAX_RETRIES: '3', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', ...env }
  return startProgram(program, args, { cwd, env: variables }, signal)
}
