import { createContext, useContext, useEffect, useRef, useState } from 'react'
import type { Loaded, RunRef } from '../shared/api'
import type { ConnectionView } from '../shared/connection'
import { isHeld, runKey, stuckSteps, type Live, type Run } from '../shared/run'
import { skillsFor, type SkillView } from '../shared/skill'
import type { ServiceView } from '../shared/tool'
import type { Setup, StoredWorkflow } from '../shared/workflow'
import { Models } from './Models'
import { Runs } from './Runs'
import { Settings } from './Settings'
import { Skills } from './Skills'
import { Tools } from './Tools'
import { Workflows } from './Workflows'
import { call, isSaved, on, saveNow, saveSoon, whenSaveFails } from './client'
import { many, openSuggestions } from './format'

export type View = 'workflows' | 'runs' | 'models' | 'skills' | 'tools' | 'settings'

/** The step whose settings are open, or 'start'. */
export interface Selection {
  id: string
  /** Counts up each time the person picks something, so that fields know when to start fresh. */
  pick: number
  /** True right after adding a step: its name gets the cursor. */
  fresh: boolean
}

interface AppState {
  data: Loaded
  /** What each running step is doing, see `livesOf`. */
  lives: ReadonlyMap<string, Live>
  go(view: View): void

  workflow: StoredWorkflow | undefined
  selected: Selection
  select(id: string, fresh?: boolean): void
  /** Follows a step whose id changed, without treating it as a new choice. */
  follow(id: string): void
  openWorkflow(id: string): void
  /** Shows the change at once and saves it a moment later. */
  edit(workflow: StoredWorkflow): void
  /** Reads everything again. */
  reload(): Promise<Loaded>

  run: Run | undefined
  openRun(run: RunRef): void
  /** Takes in a run that this page just started, before the first news about it arrives. */
  addRun(run: Run): void

  setConnections(connections: ConnectionView[]): void
  setSkills(skills: SkillView[]): void
  setServices(services: ServiceView[]): void
  setGeneral(text: string): void

  say(text: string): void
  /** Does something and shows the reason if it fails. */
  attempt(work: () => Promise<void>): Promise<void>
}

const Context = createContext<AppState | null>(null)
export const useApp = (): AppState => useContext(Context)!

/** What one workflow can use on this computer. */
export const setupFor = (data: Loaded, workflowId: string): Setup => ({ ...data, skills: skillsFor(data.skills, workflowId) })

const liveKey = (live: Live): string => `${live.workflowId}/${live.runId}/${live.stepId}`

/** What the running steps of a run are doing right now, in the order of the steps. */
export const livesOf = (run: Run, lives: ReadonlyMap<string, Live>): Live[] =>
  run.steps.filter((s) => s.status === 'running').flatMap((s) => lives.get(`${runKey(run)}/${s.id}`) ?? [])

/** Whether a run cannot go on without the person, at least in one of its branches. */
export const needsYou = (run: Run, lives: ReadonlyMap<string, Live>): boolean =>
  run.status === 'waiting' || isHeld(run) || (run.status === 'running' && livesOf(run, lives).some((l) => l.asks.length > 0))

export function App() {
  const [data, setData] = useState<Loaded | null>(null)
  const [broken, setBroken] = useState('')
  const [lives, setLives] = useState<ReadonlyMap<string, Live>>(new Map())
  const [view, setView] = useState<View>('workflows')
  const [workflowId, setWorkflowId] = useState('')
  const [selected, setSelected] = useState<Selection>({ id: 'start', pick: 0, fresh: false })
  const [openKey, setOpenKey] = useState('')
  const [note, setNote] = useState<{ text: string; bad: boolean; run?: RunRef } | null>(null)
  const showing = useRef(view)
  showing.current = view
  /** Counts everything that makes a reading of the files that started earlier too old to use. */
  const edits = useRef(0)
  /** The questions and stuck steps that were already announced. */
  const announced = useRef(new Set<string>())
  // What the app reports by itself is always newer than what a reload read from disk.
  const news = useRef(new Map<string, Run>())
  const gone = useRef(new Set<string>())

  const merged = (next: Loaded): Loaded => {
    const runs = new Map([...next.runs.map((r) => [runKey(r), r] as const), ...news.current].filter(([key]) => !gone.current.has(key)))
    return { ...next, runs: [...runs.values()].sort((a, b) => b.startedAt.localeCompare(a.startedAt)) }
  }
  const addRun = (run: Run): void => {
    const key = runKey(run)
    if (!news.current.has(key)) news.current.set(key, run)
    setData((d) => d && merged(d))
  }
  const fail = (text: string): void => setNote({ text, bad: true })
  /** Returns true the first time that something is announced. */
  const isNews = (what: string): boolean => !announced.current.has(what) && !!announced.current.add(what)

  useEffect(() => {
    on('run', (run) => {
      const before = news.current.get(runKey(run))
      news.current.set(runKey(run), run)
      setData((d) => d && merged(d))
      // What a step wrote belongs to its last try. When it starts again, it has written nothing yet.
      const over = run.steps.filter((s) => s.status !== 'running').map((s) => `${runKey(run)}/${s.id}`)
      setLives((all) => (over.some((key) => all.has(key)) ? new Map([...all].filter(([key]) => !over.includes(key))) : all))
      const fresh = (isHeld(run) || run.status !== 'running' ? stuckSteps(run) : []).filter((s) => isNews(`${runKey(run)}/${s.id} ${s.startedAt}`))
      if (run.status === 'running') {
        if (fresh.length && showing.current !== 'runs') setNote({ text: `${run.name} needs you: ${fresh[0]!.name}`, bad: false, run })
        return
      }
      // The person knows already why this run stands still.
      if (!fresh.length && stuckSteps(run).length) return
      // A schedule that finds nothing to do is no news. Neither is a change to a run that was over before.
      if (before?.status !== 'running' || run.status === 'stopped' || (run.idle && run.by === 'schedule') || showing.current === 'runs') return
      const bad = run.status === 'failed'
      const ended = bad ? 'could not finish' : run.status === 'waiting' ? 'is waiting for you' : 'is done'
      const ideas = run.status === 'done' ? openSuggestions(run).length : 0
      setNote({ text: `${run.name} ${ended}.${ideas ? ` It suggests ${many(ideas, 'thing')} to remember.` : ''}`, bad, run })
    })
    on('gone', (run) => {
      gone.current.add(runKey(run))
      news.current.delete(runKey(run))
      setData((d) => d && merged(d))
    })
    on('schedules', (schedules) => setData((d) => d && { ...d, schedules }))
    on('show', (run) => {
      setOpenKey(runKey(run))
      setView('runs')
    })
    on('live', (live) => {
      const run = { workflowId: live.workflowId, id: live.runId }
      const key = liveKey(live)
      setLives((all) => new Map(all).set(key, live))
      const fresh = live.asks.filter((a) => isNews(`${key} ask ${a.id}`))
      if (!fresh.length || showing.current === 'runs') return
      setNote({ text: `${news.current.get(runKey(run))?.name ?? 'A run'} ${fresh[0]!.form?.byModel ? `needs you: ${fresh[0]!.title}.` : `asks: ${fresh[0]!.title}?`}`, bad: false, run })
    })
    window.app.beforeClose(saveNow)
    whenSaveFails(fail)

    call('load').then(
      (first) => {
        setData(merged(first))
        setLives((all) => new Map([...first.lives.map((l) => [liveKey(l), l] as const), ...all]))
        setWorkflowId(first.workflows[0]?.id ?? '')
      },
      (error: Error) => setBroken(error.message)
    )

    // Files may have been changed in an editor while the app was in the background.
    const refresh = async (): Promise<void> => {
      const before = edits.current
      if (!isSaved()) return
      const next = await call('load').catch(() => null)
      if (next && edits.current === before && isSaved()) setData((d) => d && merged(next))
    }
    window.addEventListener('focus', () => void refresh())
  }, [])

  useEffect(() => {
    if (!note || note.bad) return
    const timer = setTimeout(() => setNote(null), 7000)
    return () => clearTimeout(timer)
  }, [note])

  if (broken) {
    return (
      <div className="page">
        <h2>The app could not open its files</h2>
        <p className="lead">{broken}</p>
      </div>
    )
  }
  if (!data) return null

  const select = (id: string, fresh = false): void => setSelected((s) => ({ id, pick: s.pick + 1, fresh }))
  const state: AppState = {
    data,
    lives,
    go(next) {
      setView(next)
      setSelected((s) => ({ ...s, fresh: false }))
    },
    workflow: data.workflows.find((w) => w.id === workflowId) ?? data.workflows[0],
    selected,
    select,
    follow: (id) => setSelected((s) => ({ ...s, id })),
    openWorkflow(id) {
      setWorkflowId(id)
      select('start')
      setView('workflows')
    },
    edit(workflow) {
      edits.current++
      setData((d) => d && { ...d, workflows: d.workflows.map((w) => (w.id === workflow.id ? workflow : w)) })
      const { id, ...content } = workflow
      saveSoon(id, () => call('saveWorkflow', id, content))
    },
    async reload() {
      const next = await call('load')
      const ids = next.workflows.map((w) => w.id)
      for (const [key, run] of news.current) if (!ids.includes(run.workflowId)) news.current.delete(key)
      edits.current++
      setData(merged(next))
      return next
    },
    run: data.runs.find((r) => runKey(r) === openKey) ?? data.runs[0],
    openRun(run) {
      setOpenKey(runKey(run))
      setView('runs')
    },
    addRun,
    setConnections(connections) {
      edits.current++
      setData((d) => d && { ...d, connections })
    },
    setSkills(skills) {
      edits.current++
      setData((d) => d && { ...d, skills })
    },
    setServices(services) {
      edits.current++
      setData((d) => d && { ...d, services })
    },
    setGeneral(general) {
      edits.current++
      setData((d) => d && { ...d, general })
      saveSoon('general', () => call('saveGeneral', general))
    },
    say: (text) => setNote({ text, bad: false }),
    attempt: async (work) => {
      try {
        setNote(null)
        await work()
      } catch (error) {
        fail((error as Error).message)
      }
    }
  }

  const waiting = data.runs.filter((r) => needsYou(r, lives)).length
  const running = data.runs.filter((r) => r.status === 'running' && !needsYou(r, lives)).length
  const counts: [number, string, string][] = [[waiting, 'waiting for you', 'count wait'], [running, 'running', 'count']]
  const views: [View, string][] = [
    ['workflows', 'Workflows'],
    ['runs', 'Runs'],
    ['models', 'Models'],
    ['skills', 'Skills'],
    ['tools', 'Tools'],
    ['settings', 'Settings']
  ]
  return (
    <Context value={state}>
      <div className="app">
        <nav className="rail" aria-label="Main">
          <h1>
            AiWorkFlow
            <wbr />
            Orchestrator
          </h1>
          {views.map(([id, name]) => (
            <button key={id} aria-current={view === id ? 'page' : undefined} onClick={() => state.go(id)}>
              {name}
              {id === 'runs' && (
                <span className="counts">
                  {counts.map(
                    ([count, text, style]) =>
                      count > 0 && (
                        <span key={text} className={style} title={`${count} ${text}`}>
                          {count}
                          <span className="vh"> {text}</span>
                        </span>
                      )
                  )}
                </span>
              )}
            </button>
          ))}
        </nav>
        <main>
          {view === 'workflows' && <Workflows />}
          {view === 'runs' && <Runs />}
          {view === 'models' && <Models />}
          {view === 'skills' && <Skills />}
          {view === 'tools' && <Tools />}
          {view === 'settings' && <Settings />}
          <div className="notes" role={note?.bad ? 'alert' : 'status'}>
            {note && (
              <div className={note.bad ? 'toast bad' : 'toast'}>
                <span>{note.text}</span>
                {note.run && (
                  <button
                    className="btn text"
                    onClick={() => {
                      state.openRun(note.run!)
                      setNote(null)
                    }}
                  >
                    Show
                  </button>
                )}
                <button className="btn text" onClick={() => setNote(null)}>
                  Close
                </button>
              </div>
            )}
          </div>
        </main>
      </div>
    </Context>
  )
}
