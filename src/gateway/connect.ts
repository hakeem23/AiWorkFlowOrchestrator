import {
  Client,
  InsufficientScopeError,
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
  UnauthorizedError,
  type ClientOptions,
  type ElicitRequestParams,
  type ElicitResult
} from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { StepError } from '../engine/runner'
import type { Service } from '../shared/tool'
import { killTree, splitCommand } from '../system/programs'
import { browserSignIn, type Vault } from './sign-in'

type Target = Pick<Service, 'name' | 'address' | 'command' | 'signIn'>

/** What a vault holds for a service that does not sign in through the browser. */
export interface Fixed {
  /** Sent with each request. */
  headers?: Record<string, string>
  /** Environment variables for a program. */
  env?: Record<string, string>
}

/** Answers a question that the service itself asks, for example whether this app may write to someone. */
export type Asker = (question: ElicitRequestParams) => Promise<ElicitResult>

export interface Line {
  client: Client
  close(): Promise<void>
}

const CONNECT_MS = 60_000

/**
 * The package would compare every answer with the description that the service gives of it, and fail if they differ a little. But at that
 * time the call is already done. An email that was sent would look as if it was not, and a model would send it again.
 * Answers only go on as text, so nothing here needs that check.
 */
const UNCHECKED = { getValidator: () => undefined } as unknown as ClientOptions['jsonSchemaValidator']

function newClient(mode: 'auto' | 'legacy', ask?: Asker): Client {
  const capabilities = ask ? { elicitation: { form: {} } } : {}
  const options: ClientOptions = { capabilities, versionNegotiation: { mode }, jsonSchemaValidator: UNCHECKED }
  const client = new Client({ name: 'AiWorkFlowOrchestrator', version: '1' }, options)
  if (ask) client.setRequestHandler('elicitation/create', ({ params }) => ask(params))
  return client
}

/** Connects to a service over MCP, either at its address or by starting its program. Without `ask`, the service cannot ask anything. */
export async function connect(target: Target, vault: Vault, signal: AbortSignal, ask?: Asker): Promise<Line> {
  const fixed: Fixed = target.signIn === 'browser' ? {} : JSON.parse((await vault.get()) || '{}')
  return target.command ? start(target, target.command, fixed, signal, ask) : reach(target, fixed, vault, signal, ask)
}

async function start({ name }: Target, line: string, { env }: Fixed, signal: AbortSignal, ask?: Asker): Promise<Line> {
  const [command, ...args] = splitCommand(line)
  if (!command) throw new StepError('Enter a command.')
  // To find out the newest version, the package would have to start the program twice.
  const client = newClient('legacy', ask)
  // It only gets a few harmless variables of this app, and what the person entered for it.
  const transport = new StdioClientTransport({ command, args, env, stderr: 'pipe' })
  let said = ''
  transport.stderr!.on('data', (part: Buffer) => (said = (said + part.toString('utf8')).slice(-2000)))
  const close = async (): Promise<void> => {
    const { pid } = transport
    // Many commands only start another program. The package would leave that one running.
    const slow = setTimeout(() => pid && killTree(pid), 1500)
    await client.close().catch(() => {})
    clearTimeout(slow)
  }
  try {
    await client.connect(transport, { signal, timeout: CONNECT_MS })
    return { client, close }
  } catch (error) {
    await close()
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') throw new StepError(`${name} could not start, because there is no program called ${command}.`)
    const end = said.trim().split('\n').slice(-4).join('\n')
    throw new StepError(`${name} did not start as an MCP server.${end ? ` It said: ${end}` : ''}`)
  }
}

async function reach({ name, address, signIn }: Target, { headers }: Fixed, vault: Vault, signal: AbortSignal, ask?: Asker): Promise<Line> {
  for (const mode of ['auto', 'legacy'] as const) {
    const client = newClient(mode, ask)
    const transport = new StreamableHTTPClientTransport(new URL(address!), {
      onInsufficientScope: 'throw',
      ...(signIn === 'browser' ? { authProvider: browserSignIn(vault, address!) } : { requestInit: { headers } })
    })
    try {
      await client.connect(transport, { signal, timeout: CONNECT_MS })
    } catch (error) {
      await client.close().catch(() => {})
      signal.throwIfAborted()
      // Some older servers break when they are asked for their version. They still work in the old way.
      if (mode === 'auto' && error instanceof SdkHttpError && error.status >= 500) continue
      throw explain(error, name)
    }
    return {
      client,
      async close() {
        // Tells the server that this is over. It does not matter if it no longer listens.
        await Promise.race([transport.terminateSession().catch(() => {}), new Promise((done) => setTimeout(done, 2000))])
        await client.close().catch(() => {})
      }
    }
  }
  throw new StepError(`${name} did not answer as an MCP server.`)
}

/** The person has to do something before this can work. Repeating it would not help. */
export class SignInError extends StepError {}

/** Turns a technical error into something the person can act on. */
export function explain(error: unknown, name: string): StepError {
  if (error instanceof StepError) return error
  // The package hides what went wrong while it asked for the version.
  if (error instanceof SdkError && error.code === SdkErrorCode.EraNegotiationFailed && error.cause instanceof Error) return explain(error.cause, name)
  if (error instanceof InsufficientScopeError) {
    return new SignInError(`This sign-in to ${name} is not allowed to do that.${error.errorDescription ? ` It said: ${error.errorDescription}` : ''}`)
  }
  const status = error instanceof SdkHttpError ? error.status : 0
  const said = error instanceof SdkHttpError ? messageIn(error.data.text) : ''
  if (error instanceof UnauthorizedError || status === 401) {
    return new SignInError(`${name} does not accept the sign-in any more. Sign in again on the Tools screen, then try this step again.`)
  }
  if (status === 403) {
    return new SignInError(`${name} does not allow this sign-in to use its tools. ${said ? `It said: ${said}` : 'Your administrator may have to turn that on.'}`)
  }
  if (status === 404) return new StepError(`There is no MCP server at the address of ${name}.`)
  if (status >= 500) return new StepError(`${name} has a problem right now (error ${status}).`, true)
  if (status) return new StepError(`${name} refused the request (error ${status}).${said ? ` It said: ${said}` : ''}`)
  if (error instanceof SdkError && error.code === SdkErrorCode.RequestTimeout) return new StepError(`${name} did not answer in time.`, true)
  if (error instanceof TypeError) return new StepError(`Could not reach ${name}.`, true)
  return new StepError(`${name} did not answer as an MCP server. ${(error as Error).message.slice(0, 300)}`)
}

/** The part of an error that is meant for people, such as "Turn on this API first". */
function messageIn(body: unknown): string {
  try {
    const { error } = JSON.parse(String(body))
    return typeof error?.message === 'string' ? error.message.slice(0, 500) : ''
  } catch {
    return ''
  }
}
