import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  OAuthError,
  UnauthorizedError,
  auth,
  type AuthProvider,
  type OAuthClientMetadata,
  type OAuthClientProvider,
  type OAuthDiscoveryState,
  type StoredOAuthClientInformation,
  type StoredOAuthTokens
} from '@modelcontextprotocol/client'

const APP = 'AiWorkFlowOrchestrator'
const WAIT_MINUTES = 5

/** Holds the secret of one service, encrypted. `get` returns '' when there is none. */
export interface Vault {
  get(): Promise<string>
  set(text: string): Promise<void>
}

/** What some services give a person who registers an app there. Others do that by themselves during the sign-in. */
export interface OwnClient {
  id: string
  secret: string
}

/** What a sign-in in the browser leaves behind. */
interface Saved {
  client?: StoredOAuthClientInformation
  /** True for a client that the person entered. Only the person can replace it. */
  own?: boolean
  tokens?: StoredOAuthTokens
  place?: OAuthDiscoveryState
}

export const hasTokens = (secret: string): boolean => secret !== '' && (JSON.parse(secret) as Saved).tokens !== undefined

/** The client that the person entered for an earlier sign-in. */
export function ownClient(secret: string): OwnClient | null {
  const { client, own }: Saved = secret ? JSON.parse(secret) : {}
  return own && client?.client_secret ? { id: client.client_id, secret: client.client_secret } : null
}

const withClient = ({ id, secret }: OwnClient): string =>
  JSON.stringify({ client: { client_id: id, client_secret: secret, token_endpoint_auth_method: 'client_secret_post' }, own: true } satisfies Saved)

/** Keeps a sign-in in a vault. The package around it knows the rest of the protocol. */
class Keeper implements OAuthClientProvider {
  private verifier = ''
  readonly expected = randomBytes(24).toString('base64url')
  readonly sdkLogger = { debug() {}, info() {}, warn() {}, error() {} }

  constructor(
    private readonly vault: Vault,
    readonly redirectUrl: string,
    readonly redirectToAuthorization: (url: URL) => Promise<void>
  ) {}

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: APP,
      redirect_uris: [this.redirectUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none'
    }
  }

  private async saved(): Promise<Saved> {
    const text = await this.vault.get()
    return text ? (JSON.parse(text) as Saved) : {}
  }
  private async change(part: Partial<Saved>): Promise<void> {
    await this.vault.set(JSON.stringify({ ...(await this.saved()), ...part }))
  }

  state = (): string => this.expected
  clientInformation = async (): Promise<StoredOAuthClientInformation | undefined> => (await this.saved()).client
  saveClientInformation = (client: StoredOAuthClientInformation): Promise<void> => this.change({ client })
  tokens = async (): Promise<StoredOAuthTokens | undefined> => (await this.saved()).tokens
  async saveTokens(tokens: StoredOAuthTokens): Promise<void> {
    // Some services only send a new renewal token when the old one changes.
    const refresh_token = tokens.refresh_token ?? (await this.saved()).tokens?.refresh_token
    await this.change({ tokens: { ...tokens, ...(refresh_token ? { refresh_token } : {}) } })
  }
  saveCodeVerifier = (verifier: string): void => void (this.verifier = verifier)
  codeVerifier = (): string => this.verifier
  discoveryState = async (): Promise<OAuthDiscoveryState | undefined> => (await this.saved()).place
  saveDiscoveryState = (place: OAuthDiscoveryState): Promise<void> => this.change({ place })

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery'): Promise<void> {
    if ((scope === 'all' || scope === 'client') && !(await this.saved()).own) await this.change({ client: undefined })
    if (scope === 'all' || scope === 'tokens') await this.change({ tokens: undefined })
    if (scope === 'all' || scope === 'discovery') await this.change({ place: undefined })
  }
}

const renewing = new WeakMap<Vault, Promise<void>>()

/** Sends the sign-in along with each request, and renews it when the service says that it has run out. */
export function browserSignIn(vault: Vault, address: string): AuthProvider {
  // Renewing never opens a page. If it does not work, the person signs in again on the Tools screen.
  const keeper = new Keeper(vault, 'http://127.0.0.1/callback', async () => {
    throw new UnauthorizedError()
  })
  let used: string | undefined
  async function renew(): Promise<void> {
    // Another step may have renewed it a moment ago. The old renewal token only works once.
    if ((await keeper.tokens())?.access_token !== used) return
    if ((await auth(keeper, { serverUrl: address })) !== 'AUTHORIZED') throw new UnauthorizedError()
  }
  return {
    token: async () => (used = (await keeper.tokens())?.access_token),
    async onUnauthorized() {
      const next = (renewing.get(vault) ?? Promise.resolve()).catch(() => {}).then(renew)
      renewing.set(vault, next)
      await next
    }
  }
}

/** Opens the service's own sign-in page and waits for the person. The sign-in is only kept when it worked to the end. */
export async function signInWithBrowser(
  address: string,
  scope: string | undefined,
  openPage: (url: string) => Promise<void>,
  signal: AbortSignal,
  own: OwnClient | null = null
): Promise<string> {
  const limit = AbortSignal.any([signal, AbortSignal.timeout(WAIT_MINUTES * 60_000)])
  const http = createServer()
  await new Promise<void>((done, fail) => http.once('error', fail).listen(0, '127.0.0.1', done))
  try {
    // Google only names addresses without a path for apps on a computer.
    const path = own ? '' : '/callback'
    const redirect = `http://127.0.0.1:${(http.address() as AddressInfo).port}${path}`
    let text = own ? withClient(own) : ''
    const keeper = new Keeper({ get: async () => text, set: async (next) => void (text = next) }, redirect, async (url) => {
      const local = ['127.0.0.1', 'localhost'].includes(url.hostname)
      if (url.protocol !== 'https:' && !local) throw new Error('This service sent an unsafe address for its sign-in page.')
      await openPage(url.href)
    })
    const stopped = new Promise<never>((_, fail) => {
      const stop = (): void => fail(new Error(signal.aborted ? 'The sign-in was cancelled.' : `Nobody signed in within ${WAIT_MINUTES} minutes.`))
      if (limit.aborted) stop()
      else limit.addEventListener('abort', stop, { once: true })
    })
    stopped.catch(() => {})
    const answered = new Promise<URLSearchParams>((done) => {
      http.on('request', (req, res) => {
        const { pathname, searchParams } = new URL(req.url!, redirect)
        // Anything on this computer can send a request here. Only the real answer knows the state.
        if (pathname !== (path || '/') || searchParams.get('state') !== keeper.expected) return void res.writeHead(404).end()
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', connection: 'close' })
        res.end(page(searchParams.has('code') ? 'Almost done.' : 'The sign-in did not work.'))
        done(searchParams)
      })
    })
    const started = auth(keeper, { serverUrl: address, scope }).catch((error: Error) => {
      if (error instanceof TypeError) throw new Error('Could not reach the sign-in of this service.')
      throw new Error(`This service did not open a sign-in page. Maybe it needs a key instead. It said: ${error.message.slice(0, 300)}`)
    })
    if ((await Promise.race([started, stopped])) === 'REDIRECT') {
      const answer = await Promise.race([answered, stopped])
      const code = answer.get('code')
      if (!code) throw new Error(`The sign-in did not work. ${answer.get('error_description') ?? answer.get('error') ?? ''}`.trim())
      const finished = auth(keeper, { serverUrl: address, scope, authorizationCode: code, iss: answer.get('iss') ?? undefined }).catch((error: Error) => {
        const wrong = error instanceof OAuthError && ['invalid_client', 'unauthorized_client'].includes(error.code)
        if (own && wrong) throw new Error('The service did not accept the client ID and the client secret. Copy both again.')
        throw new Error(`The sign-in did not work. ${error.message.slice(0, 300)}`)
      })
      await Promise.race([finished, stopped])
    }
    return text
  } finally {
    http.closeAllConnections()
    http.close()
  }
}

const page = (text: string): string =>
  `<!doctype html><meta charset="utf-8"><title>${APP}</title><style>body{font:18px/1.5 system-ui,sans-serif;margin:20vh auto;max-width:30em;padding:0 1em;text-align:center;color-scheme:light dark}</style><h1>${text}</h1><p>Close this page and go back to ${APP}.</p>`
