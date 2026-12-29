import { useState } from 'react'
import { DEFAULT_ADDRESS, PROVIDERS, QWEN_REGIONS, signsInOnPage, type ConnectionView, type Provider, type SignIn } from '../shared/connection'
import { useApp } from './App'
import { By, Err, Field, Status, Waiting, WorkButton, useConnecting } from './bits'
import { SYSTEM, call } from './client'
import { many } from './format'

export function Models() {
  const { data } = useApp()
  return (
    <div className="page">
      <h2>Models</h2>
      <p className="lead">Every model you can pick in a step comes from one of these connections.</p>
      {data.connections.length > 0 && (
        <div className="list">
          {data.connections.map((c) => (
            <Item key={c.id} connection={c} />
          ))}
        </div>
      )}
      <div className="head">
        <h3>Add a connection</h3>
      </div>
      <Add />
    </div>
  )
}

function Item({ connection: c }: { connection: ConnectionView }) {
  const { setConnections } = useApp()
  const { error, run, waiting, connect } = useConnecting()
  const [works, setWorks] = useState(false)
  const [key, setKey] = useState<string | null>(null)
  const onPage = signsInOnPage(c)
  const needsKey = c.signIn === 'key' && !c.ready
  const entering = key !== null || needsKey

  const test = (signIn = onPage && !c.ready): Promise<void> => {
    setWorks(false)
    return (signIn ? connect : run)(async () => {
      setConnections(await call('checkConnection', c.id, key ?? undefined, signIn))
      setWorks(true)
      setKey(null)
    })
  }

  return (
    <div className="item">
      <div className="grow">
        <b>
          <By provider={c.provider}>{c.name}</By>
        </b>
        <div className="small dim">{c.ready ? (c.account ?? c.address) : (c.address ?? 'Not signed in yet')}</div>
      </div>
      <span className="small" role="status">
        {works && <Status is="done">Works</Status>}{' '}
        {c.ready && (
          <span className="dim" title={c.models.map((m) => m.name + (m.tools === false ? ' (no tools)' : '')).join('\n')}>
            {many(c.models.length, 'model')}
            {c.models.some((m) => m.tools === false) && `, ${c.models.filter((m) => m.tools).length || 'none'} can use tools`}
          </span>
        )}
      </span>
      {!entering && (
        <WorkButton busy="Testing" work={() => test()}>
          {c.ready ? 'Test' : onPage ? 'Sign in' : c.signIn === 'plan' ? 'Check sign-in' : 'Connect'}
        </WorkButton>
      )}
      {onPage && c.ready && !waiting && (
        <button className="btn" onClick={() => void test(true)}>
          Sign in again
        </button>
      )}
      {waiting && <Waiting cancel="cancelConnection" inBrowser />}
      {c.signIn === 'key' && c.ready && key === null && (
        <button className="btn" onClick={() => setKey('')}>
          Change key
        </button>
      )}
      <button
        className="btn"
        aria-label={`Remove ${c.name}`}
        onClick={() => void run(async () => setConnections(await call('removeConnection', c.id)))}
      >
        Remove
      </button>
      {entering && (
        <form className="wide" onSubmit={(e) => e.preventDefault()}>
          <KeyField label={`API key for ${c.name}`} value={key ?? ''} onChange={setKey} />
          <div className="acts">
            <WorkButton className="btn main" busy="Testing" work={() => test()}>
              Save key
            </WorkButton>
            {!needsKey && (
              <button type="button" className="btn" onClick={() => setKey(null)}>
                Cancel
              </button>
            )}
          </div>
        </form>
      )}
      {error && (
        <div className="wide">
          <Err text={error} />
        </div>
      )}
    </div>
  )
}

const KeyField = ({ label, value, onChange }: { label: string; value: string; onChange(key: string): void }) => (
  <Field label={label} hint={`Encrypted by ${SYSTEM} on this computer. It is never written to a workflow, a log or an export.`}>
    {(id) => (
      <input id={id} type="password" autoComplete="off" spellCheck={false} value={value} onChange={(e) => onChange(e.target.value)} />
    )}
  </Field>
)

const HELP: Record<SignIn, string> = {
  plan:
    'Uses the Claude Code program on this computer, with the sign-in it already has. If it is not signed in yet, open a terminal and run ' +
    '"claude auth login" first. This app never sees your password. Usage counts toward your plan.',
  key: 'You pay the provider for what you use.',
  url: 'Install Ollama and add a model to it first. With this address, nothing leaves this computer.'
}
const pageHelp = (service: string, program: string): string =>
  `You sign in on the ${service} page in your browser, and usage counts toward your plan. The ${program} keeps that sign-in for ` +
  'this app only. The app never sees it, but the program has to be installed on this computer. Get it from '
const PAGES: Partial<Record<Provider, { help: string; from: string }>> = {
  openai: { help: pageHelp('ChatGPT', 'Codex program of OpenAI'), from: 'https://developers.openai.com/codex/cli' },
  grok: { help: pageHelp('Grok', 'Grok Build program of xAI'), from: 'https://docs.grok.com/build/overview' }
}
const QWEN_HELP = 'Use a pay-as-you-go key. Alibaba does not allow the keys of its Coding Plan and Token Plan for workflows, and those start with "sk-sp-".'

function Add() {
  const { setConnections, say } = useApp()
  const [provider, setProvider] = useState<Provider>('claude')
  const [signIn, setSignIn] = useState<SignIn>('plan')
  const [key, setKey] = useState('')
  const [address, setAddress] = useState(DEFAULT_ADDRESS)
  const [region, setRegion] = useState(QWEN_REGIONS[0]!.address)
  const { error, setError, run, waiting, connect } = useConnecting()
  const ways = PROVIDERS[provider].signIn
  const page = signsInOnPage({ provider, signIn }) ? PAGES[provider] : undefined

  const add = (): Promise<void> =>
    (page ? connect : run)(async () => {
      const list = await call('addConnection', { provider, signIn, key, address: provider === 'qwen' ? region : address })
      setConnections(list)
      setKey('')
      const added = list.at(-1)!
      say(`${added.name} is connected, with ${many(added.models.length, 'model')}.`)
    })

  return (
    <form className="box" onSubmit={(e) => e.preventDefault()}>
      <div className="two">
        <Field label="Provider">
          {(id) => (
            <select
              id={id}
              value={provider}
              onChange={(e) => {
                const next = e.target.value as Provider
                setProvider(next)
                setSignIn(PROVIDERS[next].signIn[0]!.id)
                setError('')
              }}
            >
              {Object.entries(PROVIDERS).map(([value, p]) => (
                <option key={value} value={value}>
                  {p.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="How to sign in">
          {(id) => (
            <select
              id={id}
              value={signIn}
              onChange={(e) => {
                setSignIn(e.target.value as SignIn)
                setError('')
              }}
            >
              {ways.map((way) => (
                <option key={way.id} value={way.id}>
                  {way.label}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      {provider === 'qwen' && (
        <Field label="Region" hint="Where you made the key. It does not work in another region.">
          {(id) => (
            <select id={id} value={region} onChange={(e) => setRegion(e.target.value)}>
              {QWEN_REGIONS.map((r) => (
                <option key={r.address} value={r.address}>
                  {r.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      )}
      {signIn === 'key' && <KeyField label="API key" value={key} onChange={setKey} />}
      {signIn === 'url' && (
        <Field label="Address">
          {(id) => <input id={id} type="text" spellCheck={false} value={address} onChange={(e) => setAddress(e.target.value)} />}
        </Field>
      )}
      <p className="small dim">
        {page ? (
          <>
            {page.help}
            <a href={page.from} target="_blank" rel="noreferrer">
              {new URL(page.from).host}
            </a>
            .
          </>
        ) : (
          `${HELP[signIn]}${provider === 'qwen' ? ` ${QWEN_HELP}` : ''}`
        )}
      </p>
      <Err text={error} />
      <div className="acts">
        <WorkButton className="btn main" busy="Testing" work={add}>
          Add connection
        </WorkButton>
        {waiting && <Waiting cancel="cancelConnection" inBrowser />}
      </div>
    </form>
  )
}
