import { useId, useRef, useState, type ReactNode } from 'react'
import type { Answer, ModelPick } from '../shared/api'
import {
  runKey,
  stuckSteps,
  type AiState,
  type ApprovalState,
  type Ask,
  type ConditionState,
  type Decision,
  type Form,
  type FormAnswers,
  type FormField,
  type Live,
  type Run,
  type StepState,
  type Suggestion
} from '../shared/run'
import { CHANGES, pickProblem } from '../shared/workflow'
import { livesOf, useApp } from './App'
import { Diff, useFile } from './RunFiles'
import { Err, Field, ModelFields, WorkButton, useWork } from './bits'
import { call } from './client'
import { listed, openSuggestions, visible } from './format'

// What a run needs from the person.

/** Text that was typed for a run stays here while another screen is open. */
const drafts = new Map<string, string>()
function useDraft(key: string): [string | undefined, (text: string) => void] {
  const [text, setText] = useState(() => drafts.get(key))
  return [
    text,
    (next) => {
      drafts.set(key, next)
      setText(next)
    }
  ]
}

const Card = ({ title, children }: { title: string; children: ReactNode }) => (
  <section className="ask" aria-label="This run needs you">
    <h3 dir="auto">{title}</h3>
    {children}
  </section>
)

/** One thing that a run needs: the answer to a question of a running step, or a decision about steps that cannot go on. */
export interface Need {
  key: string
  steps: StepState[]
  ask?: Ask
}

/** Everything a run needs from the person right now. */
export function needsOf(run: Run, lives: ReadonlyMap<string, Live>): Need[] {
  const key = (s: StepState): string => `${s.id} ${s.status} ${s.startedAt} ${s.endedAt}`
  const stuck = stuckSteps(run)
  // Steps that ran at the same time were stopped together, and go on together.
  const stopped = stuck.filter((s) => s.status === 'stopped')
  return [
    ...livesOf(run, lives).flatMap((live) => live.asks.map((ask) => ({ key: ask.id, steps: run.steps.filter((s) => s.id === live.stepId), ask }))),
    ...stuck.filter((s) => s.status !== 'stopped').map((s) => ({ key: key(s), steps: [s] })),
    ...(stopped.length ? [{ key: stopped.map(key).join(), steps: stopped }] : [])
  ]
}

/** One card for each need. What came first stays on top, so that nothing moves while the person reads or types. */
export function Needs({ run, needs }: { run: Run; needs: Need[] }) {
  const order = useRef<string[]>([])
  const keys = needs.map((n) => n.key)
  order.current = [...new Set([...order.current.filter((key) => keys.includes(key)), ...keys])]
  return order.current.map((key) => <NeedCard key={key} run={run} need={needs.find((n) => n.key === key)!} />)
}

function NeedCard({ run, need: { steps, ask } }: { run: Run; need: Need }) {
  const step = steps[0]!
  if (ask?.form?.byModel) return <ModelAsks run={run} step={step} ask={ask} form={ask.form} />
  if (ask) return ask.form ? <ServiceAsks run={run} step={step} ask={ask} form={ask.form} /> : <Question run={run} step={step} ask={ask} />
  if (steps.length > 1) return <Stopped run={run} steps={steps} />
  if (step.status !== 'waiting') return <Problem run={run} step={step} />
  if (step.type === 'approval') return <Approval run={run} step={step} />
  if (step.type === 'condition') return <Choice run={run} step={step} />
  return step.type === 'ai' ? <Limit run={run} step={step} /> : null
}

const nameOf = (run: Run, id: string | undefined): string => run.steps.find((s) => s.id === id)?.name ?? 'the earlier step'

function Approval({ run, step }: { run: Run; step: ApprovalState }) {
  const [text, setText] = useDraft(`${runKey(run)} ${step.id} ${step.rounds} file`)
  const { file, error } = useFile(run, step.shows)
  const name = step.shows.split('/').at(-1)!
  const fixed = name === CHANGES
  const changed = text !== undefined && file !== null && text.trim() !== file.trim()
  return (
    <Card title={step.name}>
      <p>
        {fixed
          ? 'These are all changes in the code folder of this run.'
          : `Read ${name} from ${nameOf(run, step.shows.split('/')[0])}. You can change it here. The next steps get your version.`}
      </p>
      <Err text={error} />
      {file !== null && (fixed ? <Diff text={file} /> : <textarea className="doc" aria-label={name} dir="auto" value={text ?? file} onChange={(e) => setText(e.target.value)} />)}
      <Answering
        run={run}
        step={step}
        yes={changed ? 'Approve my version' : 'Approve and continue'}
        answer={changed ? { ok: true, text } : { ok: true }}
        no={step.onReject && 'Send back'}
        label="What should change?"
        hint={changed ? 'Your changes to the file are not kept when you send it back. Say here what you want instead.' : ''}
        send={`Send back to ${nameOf(run, step.onReject)}`}
      />
    </Card>
  )
}

/** The question of a condition, when the person has to answer it. */
function Choice({ run, step }: { run: Run; step: ConditionState }) {
  const { attempt } = useApp()
  const { file } = useFile(run, step.shows)
  const [from, name] = step.shows.split('/')
  return (
    <Card title={step.name}>
      {step.error && (
        <p role="alert">
          {nameOf(run, step.decides ?? undefined)} should have answered this, but {step.error}
        </p>
      )}
      <p>
        Your answer decides how the run goes on.
        {file !== null && ` This is ${name} from ${nameOf(run, from)}:`}
      </p>
      {file !== null && (
        <pre className="tall" tabIndex={0} aria-label={name}>
          {file}
        </pre>
      )}
      <div className="acts">
        {step.branches.map((branch) => (
          <WorkButton key={branch} busy="Going on" work={() => attempt(() => call('chooseBranch', run, step.id, branch))}>
            {branch}
          </WorkButton>
        ))}
      </div>
    </Card>
  )
}

/** A check that found problems too often. */
function Limit({ run, step }: { run: Run; step: AiState }) {
  return (
    <Card title={`${step.name} found problems ${step.failures === 1 ? 'once' : `${step.failures} times in a row`}`}>
      <p>What it found is below, in {step.writes}. You decide how to go on.</p>
      <Answering
        run={run}
        step={step}
        yes="Go on anyway"
        answer={{ ok: true }}
        no="Try again"
        label="Your notes, if you want to add something"
        hint="The step that is repeated gets them together with what was found."
        send="Try once more"
        optional
      />
    </Card>
  )
}

interface AnsweringProps {
  run: Run
  step: StepState
  yes: string
  answer: Answer
  /** '' when there is no way back. */
  no: string
  label: string
  hint: string
  send: string
  optional?: boolean
}

/** Go on, or go back with notes. The field for the notes only shows up for going back, so that nothing typed gets lost. */
function Answering({ run, step, yes, answer, no, label, hint, send, optional }: AnsweringProps) {
  const { attempt } = useApp()
  const [notes, setNotes] = useDraft(`${runKey(run)} ${step.id} ${step.rounds} notes`)
  const [back, setBack] = useState(!!notes)
  const { error, setError, run: tryTo } = useWork()
  if (!back) {
    return (
      <div className="acts">
        {/* Going on although a check found problems is nothing the app should suggest. */}
        <WorkButton className={optional ? 'btn' : 'btn main'} busy="Going on" work={() => attempt(() => call('answerRun', run, step.id, answer))}>
          {yes}
        </WorkButton>
        {no && (
          <button className="btn" onClick={() => setBack(true)}>
            {no}
          </button>
        )}
      </div>
    )
  }
  return (
    <div className="other">
      <Field label={label} hint={hint} error={error}>
        {(id) => (
          <textarea
            id={id}
            className="low"
            dir="auto"
            autoFocus
            value={notes ?? ''}
            onChange={(e) => {
              setNotes(e.target.value)
              setError('')
            }}
          />
        )}
      </Field>
      <div className="acts">
        <WorkButton
          className="btn main"
          busy="Sending"
          work={() =>
            tryTo(async () => {
              if (!optional && !notes?.trim()) throw new Error('Say what should change.')
              await call('answerRun', run, step.id, { ok: false, notes: notes ?? '' })
            })
          }
        >
          {send}
        </WorkButton>
        <button
          className="btn"
          onClick={() => {
            setNotes('')
            setBack(false)
          }}
        >
          Cancel
        </button>
      </div>
    </div>
  )
}

/** Values that people write in several lines, or that are too long for one. */
const isLong = (name: string, value: string): boolean => /\n|.{80}/.test(value) || /body|text|comment|description|content|message/i.test(name)

/** Something a model wants to do. Shows what exactly would happen, and lets the person correct the words first. */
function Question({ run, step, ask }: { run: Run; step: StepState; ask: Ask }) {
  const { attempt } = useApp()
  const [reason, setReason] = useState<string | null>(null)
  const [draft, setDraft] = useDraft(`${runKey(run)} ${step.id} ${ask.id} ${step.startedAt}`)
  const mine: Record<string, string> | null = draft ? JSON.parse(draft) : null
  const own = ask.fields.filter((f) => f.name !== undefined)
  const changes = Object.fromEntries(own.flatMap((f) => (mine && f.name! in mine && mine[f.name!] !== f.value ? [[f.name!, mine[f.name!]!]] : [])))
  const changed = Object.keys(changes).length > 0
  const decide = (decision: Decision) => (): Promise<void> => attempt(() => call('decide', run, ask.id, decision))
  return (
    <Card title={`${step.name} wants to use a tool`}>
      <p>
        <b>{ask.title}</b>
      </p>
      {ask.warning && (
        <p className="warn" role="alert">
          {visible(ask.warning)}
        </p>
      )}
      <dl>
        {ask.fields.map(({ label, value, name }, i) => {
          if (mine && name !== undefined) {
            const props = { 'aria-label': label, dir: 'auto', value: mine[name] ?? value }
            const set = (e: { target: { value: string } }): void => setDraft(JSON.stringify({ ...mine, [name]: e.target.value }))
            return (
              <div key={i}>
                <dt>{label}</dt>
                <dd className="edit">{isLong(name, value) ? <textarea className="high" {...props} onChange={set} /> : <input type="text" {...props} onChange={set} />}</dd>
              </div>
            )
          }
          return (
            <div key={i}>
              <dt>{label}</dt>
              <dd dir="auto" tabIndex={0}>
                {visible(value)}
              </dd>
            </div>
          )
        })}
      </dl>
      {!ask.canRepeat && <p className="small dim">This sends something to the outside, so you are asked every time.</p>}
      {reason === null ? (
        <div className="acts">
          <WorkButton className="btn main" work={decide({ allow: true, always: false, changes })}>
            {changed ? 'Allow my version' : 'Allow'}
          </WorkButton>
          {ask.canRepeat && !mine && <WorkButton work={decide({ allow: true, always: true })}>Allow for the rest of this step</WorkButton>}
          {own.length > 0 && (
            <button className="btn" onClick={() => setDraft(mine ? '' : '{}')}>
              {mine ? 'Undo my changes' : 'Change the text'}
            </button>
          )}
          <button className="btn" onClick={() => setReason('')}>
            Don't allow
          </button>
        </div>
      ) : (
        <div className="other">
          <Field label="Why not?" hint="The model reads this and goes on without the tool. You can leave it empty.">
            {(id) => <input id={id} type="text" dir="auto" autoFocus value={reason} onChange={(e) => setReason(e.target.value)} />}
          </Field>
          <div className="acts">
            <WorkButton className="btn main" work={decide({ allow: false, reason })}>
              Don't allow
            </WorkButton>
            <button className="btn" onClick={() => setReason(null)}>
              Cancel
            </button>
          </div>
        </div>
      )}
    </Card>
  )
}

/** A question of a service itself, such as whether this app may write to someone. Nothing is filled in, because only the person can answer it. */
function ServiceAsks({ run, step, ask, form }: { run: Run; step: StepState; ask: Ask; form: Form }) {
  const [answers, setAnswers] = useState<FormAnswers>({})
  const { error, setError, run: tryTo } = useWork()
  const set = (name: string, value: FormAnswers[string]): void => {
    setAnswers({ ...answers, [name]: value })
    setError('')
  }
  return (
    <Card title={ask.title}>
      <p dir="auto" className="says">
        {visible(form.text)
          .split(/\*\*(.+?)\*\*/)
          .map((part, i) => (i % 2 ? <b key={i}>{part}</b> : part))}
      </p>
      <div className="other">
        {form.fields.map((f) => (
          <FormInput key={f.name} field={f} value={answers[f.name]} onChange={(value) => set(f.name, value)} />
        ))}
      </div>
      <p className="small dim">
        {step.name} waits for your answer. Whatever you pick here, this app still asks you every time before it writes to other people.
      </p>
      <Err text={error} />
      <div className="acts">
        <WorkButton
          className="btn main"
          busy="Sending"
          work={() =>
            tryTo(async () => {
              const empty = (value: unknown): boolean => value === undefined || value === '' || (Array.isArray(value) && !value.length)
              const missing = form.fields.find((f) => f.required && empty(answers[f.name]))
              if (missing) throw new Error(`Answer this first: ${missing.label}`)
              await call('decide', run, ask.id, { allow: true, always: false, answers })
            })
          }
        >
          Send my answer
        </WorkButton>
        <WorkButton work={() => tryTo(() => call('decide', run, ask.id, { allow: false, reason: '' }))}>Don't answer</WorkButton>
      </div>
    </Card>
  )
}

/** Questions of the model. What was typed stays while the person looks something up on another screen. */
function ModelAsks({ run, step, ask, form }: { run: Run; step: StepState; ask: Ask; form: Form }) {
  const [draft, setDraft] = useDraft(`${runKey(run)} ${step.id} ${ask.id} ${step.startedAt}`)
  const { error, setError, run: tryTo } = useWork()
  /** For each question: what was picked, and the own answer, or null when there is none. */
  const mine: Record<string, { picked: string[]; own: string | null }> = draft ? JSON.parse(draft) : {}
  const answers: FormAnswers = Object.fromEntries(
    form.fields.map(({ name }) => [name, mine[name] ? [...mine[name].picked, mine[name].own ?? ''].filter((text) => text.trim()) : []])
  )
  return (
    <Card title={ask.title}>
      <div className="other">
        {form.fields.map((f) => {
          const now = mine[f.name] ?? { picked: [], own: null }
          const set = (next: typeof now): void => {
            setDraft(JSON.stringify({ ...mine, [f.name]: next }))
            setError('')
          }
          const own = (label: string): ReactNode => (
            <textarea className="low" dir="auto" aria-label={label} value={now.own ?? ''} onChange={(e) => set({ ...now, own: e.target.value })} />
          )
          const several = f.kind === 'many'
          const type = several ? 'checkbox' : 'radio'
          const group = `${ask.id} ${f.name}`
          return (
            <fieldset key={f.name} className="f">
              <legend dir="auto" className="says">
                {visible(f.label)}
              </legend>
              {f.options.map(({ value, label }) => (
                <label key={value} className="check">
                  <input
                    type={type}
                    name={group}
                    checked={now.picked.includes(value)}
                    onChange={(e) =>
                      set(several ? { ...now, picked: e.target.checked ? [...now.picked, value] : now.picked.filter((v) => v !== value) } : { picked: [value], own: null })
                    }
                  />
                  <span dir="auto">{visible(label)}</span>
                </label>
              ))}
              {f.options.length > 0 && (
                <label className="check">
                  <input
                    type={type}
                    name={group}
                    checked={now.own !== null}
                    onChange={(e) => set({ picked: several ? now.picked : [], own: e.target.checked ? '' : null })}
                  />
                  <span>Something else</span>
                </label>
              )}
              {(!f.options.length || now.own !== null) && own(f.options.length ? `Your own answer: ${f.label}` : f.label)}
            </fieldset>
          )
        })}
      </div>
      <p className="small dim">The model gets your answers, and they are saved in the folder of this run. So do not enter passwords.</p>
      <Err text={error} />
      <div className="acts">
        <WorkButton
          className="btn main"
          busy="Sending"
          work={() =>
            tryTo(async () => {
              if (Object.values(answers).every((a) => !(a as string[]).length)) throw new Error('Answer at least one question, or let the model decide.')
              await call('decide', run, ask.id, { allow: true, always: false, answers })
            })
          }
        >
          {form.fields.length === 1 ? 'Send my answer' : 'Send my answers'}
        </WorkButton>
        <WorkButton work={() => tryTo(() => call('decide', run, ask.id, { allow: false, reason: '' }))}>Let the model decide</WorkButton>
      </div>
    </Card>
  )
}

function FormInput({ field: f, value, onChange }: { field: FormField; value: FormAnswers[string] | undefined; onChange(value: FormAnswers[string]): void }) {
  const group = useId()
  if (f.kind === 'yesno' || f.kind === 'one' || f.kind === 'many') {
    const all = Array.isArray(value) ? value : []
    const choices =
      f.kind === 'yesno'
        ? [{ value: true, label: 'Yes' }, { value: false, label: 'No' }].map((o) => ({ ...o, picked: value === o.value }))
        : f.options.map((o) => ({ ...o, picked: f.kind === 'one' ? value === o.value : all.includes(o.value) }))
    return (
      <fieldset className="f">
        <legend>{f.label}</legend>
        {f.hint && <p className="small dim">{f.hint}</p>}
        {choices.map((o) => (
          <label key={String(o.value)} className="check">
            {f.kind === 'many' ? (
              <input
                type="checkbox"
                checked={o.picked}
                onChange={(e) => onChange(e.target.checked ? [...all, String(o.value)] : all.filter((v) => v !== o.value))}
              />
            ) : (
              <input type="radio" name={group} checked={o.picked} onChange={() => onChange(o.value)} />
            )}
            <span dir="auto">{visible(o.label)}</span>
          </label>
        ))}
      </fieldset>
    )
  }
  return (
    <Field label={f.label} hint={f.hint}>
      {(id) =>
        f.kind === 'number' ? (
          <input id={id} type="number" step="any" onChange={(e) => onChange(e.target.value === '' ? '' : Number(e.target.value))} />
        ) : (
          <input id={id} type="text" dir="auto" value={String(value ?? '')} onChange={(e) => onChange(e.target.value)} />
        )
      }
    </Field>
  )
}

/** What the steps want later runs to know. Nothing is kept unless the person says so. */
export function Suggestions({ run }: { run: Run }) {
  const open = openSuggestions(run)
  if (run.status === 'running' || !open.length) return null
  return (
    <section className="box ideas" aria-label="Suggestions to remember">
      <h3>Remember this for later runs?</h3>
      <p className="small dim">
        Every step of this workflow gets what you keep. Read it first: it can come from an email or a file that someone else wrote. You can
        also change the words.
      </p>
      {open.map((s) => (
        <Idea key={s.id} run={run} idea={s} />
      ))}
    </section>
  )
}

function Idea({ run, idea }: { run: Run; idea: Suggestion }) {
  const [text = visible(idea.text), setText] = useDraft(`${runKey(run)} idea ${idea.id}`)
  const { error, setError, run: tryTo } = useWork()
  const answer = (kept: string | null) => (): Promise<void> => tryTo(() => call('answerSuggestion', run, idea.id, kept))
  return (
    <div className="idea">
      <Field label={`From ${idea.step}`} error={error}>
        {(id) => (
          <textarea
            id={id}
            className="low"
            dir="auto"
            value={text}
            onChange={(e) => {
              setText(e.target.value)
              setError('')
            }}
          />
        )}
      </Field>
      <div className="acts tight">
        <WorkButton busy="Saving" work={answer(text)}>
          Keep
        </WorkButton>
        <WorkButton busy="Saving" work={answer(null)}>
          Don't keep
        </WorkButton>
      </div>
    </div>
  )
}

/** What went wrong at a step, or where the run was stopped, and everything the person can do about it. */
function Problem({ run, step }: { run: Run; step: StepState }) {
  const stopped = step.status === 'stopped'
  return (
    <Card title={stopped ? `Stopped at ${step.name}` : `${step.name} could not finish`}>
      {step.error && (
        <p role="alert" dir="auto">
          {step.error}
        </p>
      )}
      <Repair run={run} step={step} again={stopped ? 'Continue' : 'Try again'} />
    </Card>
  )
}

/** Steps that ran at the same time when the run was stopped. */
function Stopped({ run, steps }: { run: Run; steps: StepState[] }) {
  const { attempt } = useApp()
  return (
    <Card title={`Stopped at ${listed(steps.map((s) => s.name))}`}>
      <div className="acts">
        <WorkButton className="btn main" busy="Starting" work={() => attempt(() => call('retryRun', run, steps[0]!.id))}>
          Continue
        </WorkButton>
      </div>
      <p className="small dim">They all go on together, also when you change one of them first:</p>
      {steps.map((step) => step.type === 'ai' && <Repair key={step.id} run={run} step={step} again="" />)}
    </Card>
  )
}

/** Runs a step again, maybe with another model, or leaves it out. Without `again`, only a change makes it start here. */
function Repair({ run, step, again }: { run: Run; step: StepState; again: string }) {
  const { data, attempt } = useApp()
  const [pick, setPick] = useState<ModelPick | null>(null)
  const problem = pick && pickProblem(pick, data.connections)
  const start = async (): Promise<void> => {
    if (problem) throw new Error(problem.text)
    await call('retryRun', run, step.id, pick ?? undefined)
  }
  return (
    <div role="group" aria-label={step.name} className={again ? undefined : 'other'}>
      {!again && <b dir="auto">{step.name}</b>}
      {pick && (
        <div className="other">
          <ModelFields value={pick} onChange={setPick} connections={data.connections} problem={problem} />
          <p className="small dim">This changes only this run, not the workflow.</p>
        </div>
      )}
      <div className={again ? 'acts' : 'acts tight'}>
        {(again || pick) && (
          <WorkButton className="btn main" busy="Starting" work={() => attempt(start)}>
            {pick ? 'Try with this model' : again}
          </WorkButton>
        )}
        {step.type === 'ai' && (
          <>
            {pick ? (
              <button className="btn" onClick={() => setPick(null)}>
                Keep the same model
              </button>
            ) : (
              <button className="btn" onClick={() => setPick({ connection: step.connection, model: step.model, effort: step.effort })}>
                Use another model
              </button>
            )}
            <WorkButton busy="Skipping" work={() => attempt(() => call('skipStep', run, step.id))}>
              Skip this step
            </WorkButton>
          </>
        )}
      </div>
    </div>
  )
}
