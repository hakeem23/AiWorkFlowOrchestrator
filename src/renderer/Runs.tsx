import { Fragment, useEffect, useRef, useState } from 'react'
import { inPlace, inside, isBlock, type Place } from '../shared/flow'
import { runKey, type Change, type Run, type StepState } from '../shared/run'
import { livesOf, needsYou, useApp } from './App'
import { Needs, Suggestions, needsOf } from './Needs'
import { LiveText, RunFile } from './RunFiles'
import { By, Effort, Err, Status, WorkButton, useNow } from './bits'
import { call } from './client'
import { STEP_LABEL, cost, many, openSuggestions, runLabel, shownStatus, took, totalCost, visible, when } from './format'

export function Runs() {
  const { data, run, lives, openRun } = useApp()
  if (!run) {
    return (
      <div className="page">
        <h2>Runs</h2>
        <p className="lead">Nothing has run yet. Open a workflow and press Run.</p>
      </div>
    )
  }
  return (
    <>
      <div className="bar">
        <h2>Runs</h2>
      </div>
      <div className="runs">
        <div className="runlist">
          {data.runs.map((r) => {
            const status = needsYou(r, lives) ? 'waiting' : r.status
            const ideas = r.status === 'running' ? 0 : openSuggestions(r).length
            return (
              <button key={runKey(r)} aria-pressed={r === run} onClick={() => openRun(r)}>
                <b dir="auto">{r.name}</b>
                <span className="dim small">{when(r.startedAt)}</span>
                <Status is={status}>{runLabel(r, status)}</Status>
                {ideas > 0 && <span className="small">{many(ideas, 'suggestion')} to remember</span>}
              </button>
            )
          })}
        </div>
        <Details key={runKey(run)} run={run} />
      </div>
    </>
  )
}

/** Which file is open. Without a path it is the one that the step writes. */
interface Look {
  step: string
  path?: string
}

const isDone = (s: StepState): boolean => s.status === 'done' || s.status === 'waiting'

function Details({ run }: { run: Run }) {
  const { lives, attempt, openWorkflow, data } = useApp()
  const [picked, setPicked] = useState<Look | null>(null)
  const now = useNow(run.status === 'running')
  const needs = needsOf(run, lives)
  const working = livesOf(run, lives)
  const status = needsYou(run, lives) ? 'waiting' : run.status

  // Follows the run by itself until the person picks a file. What the person has to read for an answer is on its card already,
  // only a check that found problems too often refers to its file here.
  const models = run.steps.filter((s) => s.type === 'ai')
  const limit = models.find((s) => s.status === 'waiting')
  const newest = limit ?? models.find((s) => s.status === 'running') ?? models.findLast(isDone)
  const shown = !limit && run.status === 'waiting'
  const look = picked ?? (newest && !shown ? { step: newest.id } : null)
  const step = models.find((s) => s.id === look?.step)
  const path = step && (look!.path ?? `${step.id}/${step.writes}`)

  // Whatever the run needs is at the top. While text comes in, the page follows it to the bottom, so it has to go back up.
  // Someone who picked a file is reading, and someone who types an answer is not done with it, so they stay where they are.
  const page = useRef<HTMLDivElement>(null)
  const known = useRef<string[]>([])
  const keys = needs.map((n) => n.key)
  useEffect(() => {
    const fresh = keys.some((key) => !known.current.includes(key))
    known.current = keys
    if (fresh && !picked && !document.activeElement?.matches('.ask textarea, .ask input')) page.current!.scrollTop = 0
  }, [keys.join()])
  return (
    <div className="page" ref={page}>
      <div className="split">
        <h2 dir="auto">{run.name}</h2>
        <div className="acts flat">
          {data.workflows.some((w) => w.id === run.workflowId) && (
            <button className="btn" onClick={() => openWorkflow(run.workflowId)}>
              Edit workflow
            </button>
          )}
          <button className="btn" onClick={() => void attempt(() => call('openFolder', { workflowId: run.workflowId, id: run.id }))}>
            Open folder
          </button>
          {(run.status === 'running' || run.status === 'waiting') && (
            <WorkButton busy="Stopping" work={() => attempt(() => call('stopRun', run))}>
              Stop run
            </WorkButton>
          )}
        </div>
      </div>
      <p className="lead">
        {[when(run.startedAt), runLabel(run, status), run.by === 'schedule' ? 'Started by its schedule' : '', totalCost(run)].filter(Boolean).join('. ')}
      </p>
      <Needs run={run} needs={needs} />
      <Suggestions run={run} />
      <div className="list">
        <Rows run={run} place={null} now={now} asked={working.filter((l) => l.asks.length).map((l) => l.stepId)} look={look} onLook={setPicked} />
      </div>
      <Changed run={run} />
      {run.project && <Code run={run} />}
      {step && path && (look!.path || isDone(step)) && (
        <RunFile key={`${path} ${step.rounds} ${step.endedAt}`} run={run} step={step} path={path} onLook={(next) => setPicked({ step: step.id, path: next })} />
      )}
      {step && !look!.path && step.status === 'running' && (
        <LiveText key={step.id} step={step} live={working.find((l) => l.stepId === step.id)} still={needs.length > 0} />
      )}
    </div>
  )
}

interface RowsProps {
  run: Run
  place: Place
  now: number
  /** The steps that wait for an answer of the person. */
  asked: string[]
  look: Look | null
  onLook(look: Look): void
}

/** The steps of the main line or of a branch. What is inside a branch is indented below its name. */
function Rows({ place, ...props }: RowsProps) {
  const { run } = props
  return inPlace(run.steps, place).map((s) => (
    <Fragment key={s.id}>
      <Row {...props} step={s} />
      {isBlock(s) &&
        s.branches.map((branch) => {
          const here = { step: s.id, branch }
          const steps = inside(run.steps, here)
          // A way that was not taken has nothing to show, unless it was taken in an earlier round.
          const left = s.type === 'condition' && s.chose !== undefined && s.chose !== branch && !steps.some((x) => x.rounds)
          return (
            steps.length > 0 && (
              <section key={branch} className="lane" aria-label={branch}>
                <p className="small">
                  <b dir="auto">{branch}</b>
                  {left && <span className="dim"> not taken</span>}
                </p>
                {!left && <Rows {...props} place={here} />}
              </section>
            )
          )
        })}
    </Fragment>
  ))
}

/** Says in a few words what a step is, or who does it. */
function About({ run, step: s }: { run: Run; step: StepState }) {
  if (s.type === 'ai') {
    return (
      <>
        <By provider={s.provider}>{s.modelName}</By>
        {s.effort && <Effort level={s.effort} />}
      </>
    )
  }
  if (s.type === 'parallel') return <span>{many(s.branches.length, 'branch', 'branches')} at the same time</span>
  if (s.type === 'condition' && s.chose !== undefined) return <span>Answer: {s.chose}</span>
  const decides = s.type === 'condition' && run.steps.find((x) => x.id === s.decides)
  return decides ? <span>{decides.name} answers this</span> : <By provider="you">You</By>
}

function Row({ run, step: s, now, asked, look, onLook }: Omit<RowsProps, 'place'> & { step: StepState }) {
  const open = look?.step === s.id
  const status = asked.includes(s.id) ? 'waiting' : shownStatus(run, s)
  const time = s.startedAt && s.type === 'ai' && (s.endedAt || s.status === 'running') && s.status !== 'skipped' ? took(s.startedAt, s.endedAt ?? now) : ''
  return (
    <div className="item">
      <div className="grow">
        <b dir="auto">{s.name}</b>
        <div className="small dim who">
          <About run={run} step={s} />
          {s.rounds > 0 && <span>Round {s.rounds + 1}</span>}
        </div>
      </div>
      {s.type === 'ai' && (isDone(s) || s.status === 'running') && (
        <button className="btn file" aria-pressed={open && !look!.path} onClick={() => onLook({ step: s.id })}>
          {s.writes}
        </button>
      )}
      {s.type === 'ai' && s.startedAt && s.status !== 'pending' && (
        <button
          className="btn text small"
          aria-pressed={open && look!.path === `${s.id}/prompt.md`}
          onClick={() => onLook({ step: s.id, path: `${s.id}/prompt.md` })}
        >
          Prompt
        </button>
      )}
      <span className="facts small">
        <Status is={status}>{s.nothing && status === 'done' ? 'Nothing to do' : STEP_LABEL[status]}</Status>
        <span className="dim">{[time, s.type === 'ai' ? cost(s) : ''].filter(Boolean).join(', ')}</span>
      </span>
    </div>
  )
}

// What a run did, and what it wrote.

const ENDED: Record<Change['status'], [string, string]> = {
  done: ['done', 'Done'],
  failed: ['failed', 'Did not work'],
  sent: ['waiting', 'Nobody knows whether it worked']
}

function Changed({ run }: { run: Run }) {
  // While the step still runs, "sent" only means that the answer is not there yet.
  const all = run.steps.flatMap((s) => (s.type === 'ai' ? s.changes.map((c) => ({ ...c, sending: c.status === 'sent' && s.status === 'running' })) : []))
  if (!all.length) return null
  return (
    <section aria-label="Changed outside this app">
      <h3 className="head">Changed outside this app</h3>
      <div className="list">
        {all.map((c, i) => (
          <div key={i} className="item">
            <div className="grow">
              <b>{c.title}</b>
              <div className="small dim clamp" dir="auto" title={visible(c.detail)}>
                {visible(c.detail)}
              </div>
            </div>
            <span className="facts small">
              <Status is={c.sending ? 'running' : ENDED[c.status][0]}>{c.sending ? 'Sending' : ENDED[c.status][1]}</Status>
              <span className="dim">{when(c.at)}</span>
            </span>
          </div>
        ))}
      </div>
    </section>
  )
}

function Code({ run }: { run: Run }) {
  const { attempt } = useApp()
  const { source, branch, from, dirty, problem, removed } = run.project!
  return (
    <section aria-label="Code">
      <h3 className="head">Code</h3>
      <div className="list">
        <div className="item">
          <div className="grow">
            <span className="file">{branch}</span>
            <div className="small dim">
              {removed
                ? `The folder of this run was removed. Its work is still on this branch in ${source}.`
                : `A branch with its own folder, made from ${from || 'the last commit'} in ${source}. Your own folder was not changed.`}
              {dirty && ' You had changes there that were not committed. This run did not have them.'}
            </div>
            {problem && !removed && <Err text={`The last changes are in the folder, but they could not be committed. Git said: ${problem}`} />}
          </div>
          {!removed && (
            <>
              <button className="btn" onClick={() => void attempt(() => call('openFolder', { workflowId: run.workflowId, id: run.id, code: true }))}>
                Open code folder
              </button>
              {run.status !== 'running' && (
                <WorkButton busy="Removing" work={() => attempt(() => call('removeCode', run))}>
                  Remove code folder
                </WorkButton>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )
}
