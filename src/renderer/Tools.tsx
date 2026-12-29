import { useState } from 'react'
import { PROJECT, type NewService, type Rule, type ServiceSignIn, type ServiceView, type Tool } from '../shared/tool'
import { useApp } from './App'
import { Choices, Err, Field, Status, Waiting, WorkButton, useConnecting } from './bits'
import { SYSTEM, call } from './client'
import { many } from './format'

const EMPTY: NewService = { name: '', address: '', command: '', signIn: 'none', key: '', email: '', header: '', env: '', clientId: '', clientSecret: '' }
const RULES: [Rule, string][] = [['allow', 'Allow'], ['ask', 'Ask me'], ['block', 'Block']]
/** Where Google lets a person register an app for only their own account. */
const GOOGLE_SETUP = 'https://console.cloud.google.com/auth/overview/personal?apis=ws,wsmcp,tasksmcp&clientType=desktop&isAgent=true'

export function Tools() {
  const { data } = useApp()
  return (
    <div className="page">
      <h2>Tools</h2>
      <p className="lead">What models may do outside their own files. A step only sees the tools you add to it.</p>
      <p className="small dim gap">
        Allow and Ask me are what a tool starts with when you add it to a step. With Ask me, you first see exactly what would happen. Block
        counts everywhere.
      </p>
      <div className="list">
        {data.services.map((s) => (
          <Item key={s.id} service={s} />
        ))}
      </div>
      <div className="head">
        <h3>Connect a service</h3>
      </div>
      <Add />
    </div>
  )
}

function Item({ service: s }: { service: ServiceView }) {
  const { setServices, attempt } = useApp()
  const { error, waiting, connect } = useConnecting()
  const [works, setWorks] = useState(false)
  const [entering, setEntering] = useState(false)
  const [input, setInput] = useState(EMPTY)
  const own = s.id === PROJECT
  const needsKey = s.signIn === 'key' && !s.ready
  const open = entering || needsKey

  const check = (values: NewService | null, again = false): Promise<void> => {
    setWorks(false)
    return connect(async () => {
      setServices(await call('checkService', s.id, values, again))
      setWorks(true)
      setEntering(false)
      setInput(EMPTY)
    })
  }
  const count = (rule: Rule): number => s.tools.filter((t) => t.rule === rule).length
  const rules = [`${count('allow')} allowed`, `${count('ask')} ask you`, count('block') ? `${count('block')} blocked` : ''].filter(Boolean).join(', ')
  const [reads, changes] = [s.tools.filter((t) => t.reads), s.tools.filter((t) => !t.reads)]

  return (
    <div className="item">
      <div className="grow">
        <b>{s.name}</b>
        <div className={own ? 'small dim' : 'dim file'}>{own ? 'You pick it under Start in a workflow.' : (s.address ?? s.command)}</div>
      </div>
      {!own && (
        <>
          <span className="small" role="status">
            {works && <Status is="done">Works</Status>}
            {!s.ready && <span className="dim">Not signed in yet</span>}
          </span>
          {!open && (
            <WorkButton busy="Testing" work={() => check(null, s.signIn === 'browser' && !s.ready)}>
              {s.ready ? 'Test' : 'Sign in'}
            </WorkButton>
          )}
          {!open && !waiting && s.ready && (s.signIn !== 'none' || s.command) && (
            <button className="btn" onClick={() => (s.signIn === 'browser' ? void check(null, true) : setEntering(true))}>
              {s.signIn === 'browser' ? 'Sign in again' : s.command ? 'Change variables' : 'Change key'}
            </button>
          )}
          {!open && !waiting && s.preset === 'gmail' && (
            <button className="btn" onClick={() => setEntering(true)}>
              Change client
            </button>
          )}
          {waiting && !open && <Waiting cancel="cancelService" inBrowser={s.signIn === 'browser'} />}
          <button className="btn" aria-label={`Remove ${s.name}`} onClick={() => void attempt(async () => setServices(await call('removeService', s.id)))}>
            Remove
          </button>
        </>
      )}
      {open && (
        <form className="wide" onSubmit={(e) => e.preventDefault()}>
          {s.command ? (
            <Variables value={input} onChange={setInput} />
          ) : s.preset === 'gmail' ? (
            <ClientFields value={input} onChange={setInput} />
          ) : (
            <KeyFields value={input} onChange={setInput} withEmail={s.preset === 'jira'} />
          )}
          <div className="acts">
            <WorkButton className="btn main" busy="Testing" work={() => check(input)}>
              {s.signIn === 'browser' ? 'Save and sign in' : 'Save'}
            </WorkButton>
            {waiting && s.signIn === 'browser' ? (
              <Waiting cancel="cancelService" inBrowser />
            ) : (
              !needsKey && (
                <button type="button" className="btn" onClick={() => setEntering(false)}>
                  Cancel
                </button>
              )
            )}
          </div>
        </form>
      )}
      {error && (
        <div className="wide">
          <Err text={error} />
        </div>
      )}
      <details className="wide tools" open={own}>
        <summary>
          {many(s.tools.length, 'tool')} <span>{rules}</span>
        </summary>
        <div>
          <ToolList title="Only read" tools={reads} service={s} />
          <ToolList title="Change or send something" tools={changes} service={s} />
        </div>
      </details>
    </div>
  )
}

function ToolList({ title, tools, service }: { title: string; tools: Tool[]; service: ServiceView }) {
  const { setServices, attempt } = useApp()
  if (!tools.length) return null
  return (
    <>
      <h4>{title}</h4>
      {tools.map((t) => (
        <div key={t.name} className="tool">
          <div className="grow">
            {t.title}
            <div className="small dim clamp" title={t.description}>
              {t.description}
            </div>
          </div>
          <Choices
            quiet
            label={`${service.name}: ${t.title}`}
            value={t.rule}
            options={RULES.filter(([rule]) => !t.sends || rule !== 'allow')}
            onChange={(rule) => void attempt(async () => setServices(await call('setRules', service.id, { [t.name]: rule })))}
          />
        </div>
      ))}
    </>
  )
}

interface Edit {
  value: NewService
  onChange(value: NewService): void
}
const SAFE = `Encrypted by ${SYSTEM} on this computer. No model ever gets it, and it is never written to a workflow, a log or an export.`

function KeyFields({ value, onChange, withEmail }: Edit & { withEmail: boolean }) {
  const set = (part: Partial<NewService>): void => onChange({ ...value, ...part })
  return (
    <>
      {withEmail && (
        <Field label="Email">
          {(id) => <input id={id} type="text" autoComplete="off" spellCheck={false} value={value.email} onChange={(e) => set({ email: e.target.value })} />}
        </Field>
      )}
      <Field label={withEmail ? 'API token' : 'Key'} hint={SAFE}>
        {(id) => <input id={id} type="password" autoComplete="off" spellCheck={false} value={value.key} onChange={(e) => set({ key: e.target.value })} />}
      </Field>
      {!withEmail && (
        <Field label="Header" hint='Leave it empty for the usual one, "Authorization".'>
          {(id) => <input id={id} type="text" spellCheck={false} value={value.header} onChange={(e) => set({ header: e.target.value })} />}
        </Field>
      )}
    </>
  )
}

function ClientFields({ value, onChange }: Edit) {
  const set = (part: Partial<NewService>): void => onChange({ ...value, ...part })
  return (
    <>
      <Field label="Client ID" hint="It ends with .apps.googleusercontent.com.">
        {(id) => <input id={id} type="text" autoComplete="off" spellCheck={false} value={value.clientId} onChange={(e) => set({ clientId: e.target.value })} />}
      </Field>
      <Field label="Client secret" hint={SAFE}>
        {(id) => (
          <input id={id} type="password" autoComplete="off" spellCheck={false} value={value.clientSecret} onChange={(e) => set({ clientSecret: e.target.value })} />
        )}
      </Field>
    </>
  )
}

const Variables = ({ value, onChange }: Edit) => (
  <Field label="Variables for the program" hint={`One per line, such as API_KEY=abc. Leave it empty if it needs none. ${SAFE}`}>
    {(id) => (
      <textarea id={id} className="low file" spellCheck={false} value={value.env} onChange={(e) => onChange({ ...value, env: e.target.value })} />
    )}
  </Field>
)

/** Services that the app knows more about, so that nobody has to look up their address. */
const KNOWN = { jira: 'Jira', gmail: 'Gmail' }
type Known = keyof typeof KNOWN
type Kind = Known | 'address' | 'command'
const isKnown = (kind: Kind): kind is Known => kind in KNOWN

function Add() {
  const { data, setServices, say } = useApp()
  const { error, setError, waiting, connect } = useConnecting()
  const free = (Object.keys(KNOWN) as Known[]).filter((id) => !data.services.some((s) => s.preset === id))
  const [picked, setPicked] = useState<Kind>('jira')
  const kind = isKnown(picked) && !free.includes(picked) ? (free[0] ?? 'address') : picked
  const [input, setInput] = useState<NewService>({ ...EMPTY, signIn: 'browser' })
  const set = (part: Partial<NewService>): void => {
    setInput({ ...input, ...part })
    setError('')
  }
  const add = (): Promise<void> =>
    connect(async () => {
      const all = await call('addService', isKnown(kind) ? { ...input, preset: kind } : kind === 'command' ? { ...input, signIn: 'none' } : { ...input, command: '' })
      setServices(all)
      setInput({ ...EMPTY, signIn: 'browser' })
      const added = all.at(-1)!
      say(`${added.name} is connected, with ${many(added.tools.length, 'tool')}.`)
    })

  return (
    <form className="box" onSubmit={(e) => e.preventDefault()}>
      <div className="two">
        <Field label="Service">
          {(id) => (
            <select
              id={id}
              value={kind}
              onChange={(e) => {
                setPicked(e.target.value as Kind)
                set({ signIn: e.target.value === 'address' ? 'none' : 'browser' })
              }}
            >
              {free.map((id) => (
                <option key={id} value={id}>
                  {KNOWN[id]}
                </option>
              ))}
              <option value="address">Another service, by address (MCP)</option>
              <option value="command">A program on this computer (MCP)</option>
            </select>
          )}
        </Field>
        {kind !== 'command' && kind !== 'gmail' && (
          <Field label="How to sign in">
            {(id) => (
              <select id={id} value={input.signIn} onChange={(e) => set({ signIn: e.target.value as ServiceSignIn })}>
                {kind === 'address' && <option value="none">No sign-in needed</option>}
                <option value="browser">In my browser</option>
                <option value="key">{kind === 'jira' ? 'Email and API token' : 'Key'}</option>
              </select>
            )}
          </Field>
        )}
      </div>
      {!isKnown(kind) && (
        <Field label="Name">
          {(id) => <input id={id} type="text" dir="auto" maxLength={120} value={input.name} onChange={(e) => set({ name: e.target.value })} />}
        </Field>
      )}
      {kind === 'address' && (
        <Field label="Address" hint="The MCP address from the documentation of the service, such as https://example.com/mcp.">
          {(id) => <input id={id} type="text" spellCheck={false} value={input.address} onChange={(e) => set({ address: e.target.value })} />}
        </Field>
      )}
      {kind === 'command' && (
        <>
          <Field label="Command" hint="Such as npx -y some-mcp-server. It runs with your rights, so only add a program that you trust.">
            {(id) => (
              <input id={id} type="text" className="file" spellCheck={false} value={input.command} onChange={(e) => set({ command: e.target.value })} />
            )}
          </Field>
          <Variables value={input} onChange={(next) => set(next)} />
        </>
      )}
      {kind !== 'command' && input.signIn === 'key' && <KeyFields value={input} onChange={(next) => set(next)} withEmail={kind === 'jira'} />}
      {kind === 'jira' && (
        <p className="small dim">
          {input.signIn === 'browser'
            ? 'Your browser opens a page of Atlassian, the company behind Jira. Sign in there and pick your site. This app never sees your password. It asks for reading and changing tickets, not for deleting them.'
            : 'This only works if an admin of your organization allows API tokens for the Atlassian MCP server. If it does not work, sign in with your browser.'}
        </p>
      )}
      {kind === 'gmail' && (
        <>
          <p className="small">Google only lets in apps that somebody registered. You do that once, for free, with your own account:</p>
          <ol className="small">
            <li>
              Open Google's setup page and sign in with the account that has your email.
              <div className="acts tight">
                <a className="btn" href={GOOGLE_SETUP} target="_blank" rel="noreferrer">
                  Open Google's setup page
                </a>
              </div>
            </li>
            <li>Create a project there. Any name is fine.</li>
            <li>Tick "Use this client for an AI-powered agent", accept Google's terms and press Continue.</li>
            <li>Copy the client ID and the client secret into these fields:</li>
          </ol>
          <ClientFields value={input} onChange={(next) => set(next)} />
          <p className="small dim">
            Then your browser opens a page of Google, where you let the app in. This app never sees your password. It asks for reading and
            writing emails, not for deleting them for good or changing your settings. Before an email is sent, you always see it first.
          </p>
        </>
      )}
      <Err text={error} />
      <div className="acts">
        <WorkButton className="btn main" busy="Connecting" work={add}>
          Connect
        </WorkButton>
        {waiting && <Waiting cancel="cancelService" inBrowser={kind !== 'command' && input.signIn === 'browser'} />}
      </div>
    </form>
  )
}
