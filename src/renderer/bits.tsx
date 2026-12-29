import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react'
import { startEffort, type ConnectionView } from '../shared/connection'
import { CANCELLED, type ModelPick } from '../shared/api'
import type { Problem } from '../shared/workflow'
import { call } from './client'

/** A name with the color of its provider. */
export const By = ({ provider, children }: { provider: string; children: ReactNode }) => (
  <span className="by" style={{ '--c': `var(--${provider})` } as CSSProperties}>
    <span>{children}</span>
  </span>
)

const BARS: Record<string, number> = { off: 0, low: 1, medium: 2, high: 3, on: 3, xhigh: 4, max: 5 }

export const Effort = ({ level }: { level: string }) => (
  <span className="effort">
    <span className="meter" aria-hidden="true">
      {[4, 6, 9, 11, 14].map((height, i) => (
        <i key={height} style={{ height }} className={i < (BARS[level] ?? 3) ? 'on' : undefined} />
      ))}
    </span>
    {level}
  </span>
)

export const Status = ({ is, children }: { is: string; children: ReactNode }) => <span className={`st ${is}`}>{children}</span>

/** Does something for a form or dialog. If it fails, `error` holds the reason, to be shown right there. */
export function useWork(): { error: string; setError(text: string): void; run(work: () => Promise<void>): Promise<void> } {
  const [error, setError] = useState('')
  const run = async (work: () => Promise<void>): Promise<void> => {
    setError('')
    await work().catch((problem: Error) => setError(problem.message))
  }
  return { error, setError, run }
}

/** The same, for work that may wait for the person's browser. They can stop it with the button in `Waiting`. */
export function useConnecting(): ReturnType<typeof useWork> & { waiting: boolean; connect(work: () => Promise<void>): Promise<void> } {
  const work = useWork()
  const [waiting, setWaiting] = useState(false)
  const connect = (reach: () => Promise<void>): Promise<void> =>
    work.run(async () => {
      setWaiting(true)
      try {
        await reach()
      } catch (problem) {
        if ((problem as Error).message !== CANCELLED) throw problem
      } finally {
        setWaiting(false)
      }
    })
  return { ...work, waiting, connect }
}

export const Waiting = ({ cancel, inBrowser }: { cancel: 'cancelService' | 'cancelConnection'; inBrowser: boolean }) => (
  <>
    <button type="button" className="btn" onClick={() => void call(cancel)}>
      Cancel
    </button>
    {inBrowser && (
      <span className="small dim" role="status">
        Finish signing in in your browser. This page then goes on by itself.
      </span>
    )}
  </>
)

/** A few choices next to each other. With `quiet`, only screen readers get the label. */
export function Choices<T extends string>(props: {
  label: string
  quiet?: boolean
  value: T | null
  options: readonly (readonly [T, string])[]
  onChange(value: T): void
  error?: string
}) {
  const name = useId()
  return (
    <fieldset className={props.quiet ? 'f bare' : 'f'}>
      <legend className={props.quiet ? 'vh' : undefined}>{props.label}</legend>
      <div className="seg">
        {props.options.map(([value, text]) => (
          <label key={value}>
            <input className="vh" type="radio" name={name} checked={value === props.value} onChange={() => props.onChange(value)} />
            {text}
          </label>
        ))}
      </div>
      <Err text={props.error} />
    </fieldset>
  )
}

interface FieldProps {
  label: string
  /** Only screen readers get the label. */
  quiet?: boolean
  hint?: string
  error?: string
}

/** A label with its control, and what is wrong with it below. */
export function Field({ label, quiet, hint, error, children }: FieldProps & { children: (id: string) => ReactNode }) {
  const id = useId()
  return (
    <div className="f">
      <label htmlFor={id} className={quiet ? 'vh' : undefined}>
        {label}
      </label>
      {children(id)}
      {hint && <p className="small dim">{hint}</p>}
      <Err text={error} />
    </div>
  )
}

export const Err = ({ text }: { text?: string }) => (text ? <p className="err" role="alert">{text}</p> : null)

/**
 * A text box that only passes on values that are fine. While the text has a problem it stays in the box with the reason
 * below it. When the person leaves the box like that, the value from before they started typing comes back.
 */
export function CheckedInput(props: FieldProps & {
  value: string
  check(text: string): string
  onChange(text: string): void
  onDone?(): void
  type?: 'text' | 'number'
  className?: string
  /** Puts the cursor here with everything selected, each time this changes to another number above 0. */
  focus?: number
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const box = useRef<HTMLInputElement>(null)
  const before = useRef(props.value)
  useEffect(() => {
    if (props.focus) box.current?.select()
  }, [props.focus])
  return (
    <Field label={props.label} quiet={props.quiet} hint={props.hint} error={(draft !== null && props.check(draft)) || props.error}>
      {(id) => (
        <input
          id={id}
          ref={box}
          type={props.type ?? 'text'}
          className={props.className}
          dir="auto"
          value={draft ?? props.value}
          onChange={(e) => {
            const text = e.target.value
            setDraft(text)
            if (!props.check(text)) props.onChange(props.type === 'number' ? text : text.trim())
          }}
          onFocus={() => (before.current = props.value)}
          onBlur={() => {
            setDraft(null)
            // Deleting a name letter by letter passes on every shorter name, so the last one is not what anyone wants.
            if (draft !== null && props.check(draft)) props.onChange(before.current)
            else props.onDone?.()
          }}
        />
      )}
    </Field>
  )
}

/** Connection, model and effort. Never changes the effort by itself: a level the model lacks is shown as a problem. */
export function ModelFields(props: { value: ModelPick; onChange(pick: ModelPick): void; connections: ConnectionView[]; problem: Problem | null }) {
  const { value, connections, problem } = props
  const connection = connections.find((c) => c.id === value.connection)
  const model = connection?.models.find((m) => m.id === value.model)
  const choose = (connectionId: string, modelId: string | null): void => {
    const next = connections.find((c) => c.id === connectionId)
    const chosen = next?.models.find((m) => m.id === modelId) ?? next?.models[0]
    props.onChange({
      connection: connectionId || null,
      model: chosen?.id ?? null,
      effort: value.effort ?? (chosen ? startEffort(chosen) : null)
    })
  }
  return (
    <>
      <div className="two">
        <Field label="Connection">
          {(id) => (
            <select id={id} value={connection?.id ?? ''} onChange={(e) => choose(e.target.value, value.model)}>
              {!connection && <option value="">Pick one</option>}
              {connections.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          )}
        </Field>
        <Field label="Model">
          {(id) => (
            <select id={id} value={value.model ?? ''} disabled={!connection} onChange={(e) => choose(value.connection!, e.target.value)}>
              {!model && <option value={value.model ?? ''}>{value.model ?? 'Pick one'}</option>}
              {connection?.models.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.name}
                </option>
              ))}
            </select>
          )}
        </Field>
      </div>
      {problem?.field === 'model' && <div className="under"><Err text={problem.text} /></div>}
      {!!model?.efforts.length && (
        <Choices
          label="Effort"
          value={value.effort}
          options={model.efforts.map((level) => [level, level] as const)}
          onChange={(effort) => props.onChange({ ...value, effort })}
          error={problem?.field === 'effort' ? problem.text : ''}
        />
      )}
    </>
  )
}

export function Dialog({ title, close = 'Close', onClose, children }: { title: string; close?: string; onClose(): void; children: ReactNode }) {
  const box = useRef<HTMLDialogElement>(null)
  const id = useId()
  // Closing it before it leaves the page gives the focus back to the button that opened it.
  useLayoutEffect(() => {
    const dialog = box.current!
    dialog.showModal()
    return () => dialog.close()
  }, [])
  return (
    <dialog ref={box} aria-labelledby={id} onClose={onClose}>
      <div className="split">
        <h2 id={id}>{title}</h2>
        <button className="btn" onClick={() => box.current!.close()}>
          {close}
        </button>
      </div>
      {children}
    </dialog>
  )
}

/** A button that shows it is busy and cannot be pressed twice. */
export function WorkButton({ work, busy = 'Working', className = 'btn', children }: { work(): Promise<void>; busy?: string; className?: string; children: ReactNode }) {
  const [working, setWorking] = useState(false)
  const here = useRef(true)
  useEffect(() => {
    here.current = true
    return () => void (here.current = false)
  }, [])
  return (
    <button
      className={className}
      aria-disabled={working}
      onClick={() => {
        if (working) return
        setWorking(true)
        void work().finally(() => here.current && setWorking(false))
      }}
    >
      {working ? `${busy}...` : children}
    </button>
  )
}

/** The time now, updated every second while `on`. */
export function useNow(on: boolean): number {
  const [now, setNow] = useState(Date.now)
  useEffect(() => {
    if (!on) return
    setNow(Date.now())
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [on])
  return now
}
