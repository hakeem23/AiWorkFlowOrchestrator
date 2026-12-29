import { setTimeout as sleep } from 'node:timers/promises'
import type { Answer } from '../shared/api'
import { around, canGoBack, comesBefore, inPlace, inside, isBlock, lineOf, samePlace, type Place } from '../shared/flow'
import {
  isOver,
  runKey,
  type AiState,
  type Ask,
  type Change,
  type ConditionState,
  type Decision,
  type Live,
  type Run,
  type Snapshot,
  type StepState
} from '../shared/run'
import { START_FILE, changesProject, filesBefore, isAi, output, usesProject, type AiStep, type Workflow } from '../shared/workflow'
import type { RunStore } from '../store/runs'
import { sameNote } from '../shared/memory'
import { answerIn, buildPrompt, promptText, takeSuggestions, verdict, withoutSuggestions, type PromptFile } from './prompt'
import { withQuestions } from './questions'
import { skillsOf, withSkills } from './skills'

export interface StepCall {
  model: string
  effort: string | null
  system: string
  prompt: string
  maxCostUsd: number
  signal: AbortSignal
  tools: Workbench | null
  /** Called with everything written so far. */
  onText(text: string): void
  onNotice(notice: string): void
  /** Must be called before a program runs a command, because nobody can know what a command changes. */
  onCommand(command: string): Promise<void>
  /** Called whenever something was used, so that it also counts when the step fails later. */
  onUsed(used: Used): void
  /** Does something that needs the connection, and tries again a few times if only the connection was the problem. */
  request<T>(work: () => Promise<T>): Promise<T>
}

export interface Used {
  /** null when the price is not known. */
  costUsd: number | null
  inputTokens: number
  outputTokens: number
}

export interface Adapter {
  /** Does a step and returns the text for its file. */
  run(call: StepCall): Promise<string>
}

export interface ToolDef {
  name: string
  description: string
  /** The JSON schema of what it takes. */
  input: Record<string, unknown>
}

export interface ToolResult {
  text: string
  failed: boolean
}

/** Everything one step can do besides answering. It checks the rules itself, so no model can get around them. */
export interface Workbench {
  tools: ToolDef[]
  call(name: string, input: unknown): Promise<ToolResult>
  /** Set when the step works in a project folder. The program that does the step brings its own tools for that. */
  project: ProjectAccess | null
  /** More for the step to read, such as the rules of the project. */
  files: PromptFile[]
  /** Called when the model is done. Returns more files to keep next to the result. */
  finish(): Promise<{ name: string; text: string }[]>
  close(): Promise<void>
}

export interface ProjectAccess {
  folder: string
  edit: 'allow' | 'ask' | null
  run: 'allow' | 'ask' | null
  /** Asks whether the program may do something that its rules do not simply allow. `id` names this one action. */
  permit(action: { kind: 'edit' | 'run'; id: string; command?: string; fields: Ask['fields'] }): Promise<Decision>
  /** Says how an action ended that the person was asked about. */
  ended(id: string, worked: boolean): Promise<void>
}

/** What the engine does for the workbench of a step. */
export interface Hooks {
  signal: AbortSignal
  /** Shows the person what the model wants to do, and waits for the answer. */
  ask(question: Omit<Ask, 'id'>): Promise<Decision>
  /** Call this right before something outside changes, and the function it returns as soon as it is known how that went. */
  changing(title: string, detail: string): Promise<(status: Change['status']) => Promise<void>>
  /** Says how it went to read something with a tool. `problem` is '' when it worked. */
  read(title: string, problem: string): void
  notice(text: string): void
  log(event: string, details: Record<string, unknown>): Promise<void>
  /** Saves what was changed in the run. */
  save(): Promise<void>
  /** Ends the step with this message, for a problem that only the person can solve. */
  fail(message: string): void
}

export class StepError extends Error {
  /** `retry` is true when the same request may work a moment later, for example after a lost connection. */
  constructor(
    message: string,
    readonly retry = false
  ) {
    super(message)
  }
}

interface Deps {
  runs: RunStore
  adapter(step: AiState): Promise<Adapter>
  /** Prepares the tools of a step. Only called for steps that have some. */
  prepare(work: { run: Run; workflow: Workflow; step: AiStep; state: AiState; hooks: Hooks }): Promise<Workbench>
  changed(run: Run): void
  live(live: Live): void
  /** Milliseconds before the first automatic retry. */
  pause?: number
  /** Milliseconds in a minute. Tests use a shorter one. */
  minute?: number
}

/** A run while something in it runs. */
interface Active {
  run: Run
  control: AbortController
  /** The steps that run right now, by id. More than one only when they are in branches that run at the same time. */
  going: Map<string, Going>
  /** How many changes are being worked in right now, such as an answer of the person. Nothing starts meanwhile. */
  changes: number
  /** Makes the run look again at what comes next. */
  wake(): void
  /** True once nothing runs any more, while the end is being saved. */
  over: boolean
  /** An error of the app itself, for example because the disk is full. */
  problem?: Error
  done: Promise<void>
}

/** A step that runs right now. */
interface Going {
  step: AiStep
  live: Live
  asks: Map<string, (decision: Decision) => void>
  timer?: NodeJS.Timeout
}

type Ref = Pick<Run, 'workflowId' | 'id'>
export type Who = Pick<AiState, 'connection' | 'connectionName' | 'provider' | 'billing' | 'model' | 'modelName' | 'effort' | 'tools'>

const STOPPED = 'stopped'
const CLOSING = 'closing'
const BROKEN = 'broken'
const ATTEMPTS = 3
const NOTES = 'notes.md'

/** Runs the steps of a workflow, and branches at the same time. Knows nothing about any provider or service. */
export class Runner {
  private readonly active = new Map<string, Active>()
  /** The last change of each run, so that they happen one after the other and a second click cannot do the same again. */
  private readonly turns = new Map<string, Promise<void>>()
  private readonly minute: number
  private asked = 0

  constructor(private readonly deps: Deps) {
    this.minute = deps.minute ?? 60_000
  }

  /** `input` is the text of the first file, or ''. */
  async start(workflowId: string, snapshot: Snapshot, steps: StepState[], input: string, by: Run['by'] = 'person'): Promise<Run> {
    const { runs } = this.deps
    const run = await runs.create(
      { version: 1, workflowId, name: snapshot.workflow.name, status: 'running', startedAt: now(), by, suggestions: [], steps },
      snapshot
    )
    if (input) await runs.write(run, START_FILE, input)
    await runs.log(run, 'run started', { by })
    this.work(run)
    return structuredClone(run)
  }

  /** Goes on with a run that was cut off when the app closed. */
  async resume(run: Run): Promise<void> {
    for (const state of run.steps) {
      if (state.type !== 'ai' || state.status !== 'running') continue
      state.interrupted++
      const changed = state.commands > 0 || state.changes.some((c) => c.status !== 'failed')
      if (!changed && state.interrupted < 3) {
        state.status = 'pending'
        continue
      }
      state.status = 'failed'
      state.error = changed
        ? 'The app closed during this step, after the step had already run or changed something. Look at what it did before you try again.'
        : 'The app closed 3 times during this step, so it did not start again by itself.'
    }
    await this.deps.runs.log(run, 'run resumed')
    this.work(run)
  }

  /** Tries a failed or stopped step again, with another model if one is given. */
  retry(ref: Ref, stepId: string, who?: Who): Promise<void> {
    return this.goOn(ref, stepId, ['failed', 'stopped'], async (run, state) => {
      if (who && state.type === 'ai') Object.assign(state, who)
      state.status = 'pending'
      state.interrupted = 0
      await this.deps.runs.log(run, 'step tried again', { step: state.id, ...(state.type === 'ai' ? { model: state.model, effort: state.effort } : {}) })
    })
  }

  skip(ref: Ref, stepId: string): Promise<void> {
    return this.goOn(ref, stepId, ['failed', 'stopped'], async (run, state) => {
      if (state.type !== 'ai') throw new Error(state.type === 'approval' ? 'An approval cannot be skipped.' : 'A question cannot be skipped.')
      state.status = 'skipped'
      delete state.error
      await this.deps.runs.log(run, 'step skipped', { step: state.id })
    })
  }

  /** Takes the person's answer to an approval, or to a check that keeps finding problems. */
  answer(ref: Ref, stepId: string, answer: Answer): Promise<void> {
    return this.goOn(ref, stepId, ['waiting'], async (run, state) => {
      const { runs } = this.deps
      const { workflow } = await runs.snapshot(run)
      if (state.type !== 'ai' && state.type !== 'approval') throw new Error('Pick one of the answers.')
      if (!answer.ok) {
        const step = workflow.steps.find((s) => s.id === state.id)!
        const notes = answer.notes.trim()
        if (state.type === 'approval' && !notes) throw new Error('Say what should change.')
        if (notes) await runs.write(run, `${state.id}/${NOTES}`, notes + '\n')
        const goTo = state.type === 'approval' ? state.onReject : isAi(step) && step.onFail?.goTo
        await this.back(run, String(goTo), state, 'The person', notes ? [NOTES] : [])
        return
      }
      if (answer.text !== undefined && state.type === 'approval') {
        const before = (await runs.read(run, state.shows)) ?? ''
        if (before.trim() !== answer.text.trim()) {
          if (!answer.text.trim()) throw new Error('The file cannot be empty.')
          // What the model wrote stays next to the approval.
          await runs.write(run, `${state.id}/before-${state.shows.split('/').at(-1)}`, before)
          await runs.write(run, state.shows, answer.text.trim() + '\n')
          await runs.log(run, 'file changed by the person', { step: state.id, file: state.shows })
        }
      }
      Object.assign(state, { status: 'done', endedAt: now() })
      await runs.log(run, 'approved', { step: state.id })
    })
  }

  /** Takes the person's answer to the question of a condition. */
  choose(ref: Ref, stepId: string, branch: string): Promise<void> {
    return this.goOn(ref, stepId, ['waiting'], async (run, state) => {
      if (state.type !== 'condition' || !state.branches.includes(branch)) throw new Error('Pick one of the answers.')
      await this.take(run, state, branch, 'the person')
    })
  }

  /** Notes what the person decided about something that a step wants to remember. Only once the run stands still. */
  async settle(ref: Ref, id: string, status: 'kept' | 'declined'): Promise<void> {
    await this.whileStill(ref, async (run) => {
      const suggestion = run.suggestions.find((s) => s.id === id)
      if (!suggestion) throw new Error('This suggestion is not in the run any more.')
      suggestion.status = status
      await this.save(run)
      await this.deps.runs.log(run, `suggestion ${status}`, { text: suggestion.text })
    })
  }

  /** Answers what a running step asked before it used a tool. */
  decide(ref: Ref, askId: string, decision: Decision): void {
    const going = [...(this.active.get(runKey(ref))?.going.values() ?? [])]
    const answer = going.map((g) => g.asks.get(askId)).find((a) => a)
    if (!answer) throw new Error('This question is not open any more.')
    answer(decision)
  }

  async stop(ref: Ref): Promise<void> {
    const halt = async (): Promise<void> => {
      const active = this.active.get(runKey(ref))
      active?.control.abort(STOPPED)
      await active?.done
    }
    await halt()
    await this.inTurn(ref, async () => {
      await halt()
      // Nothing runs while a run waits for the person, but it can still be stopped.
      const run = await this.deps.runs.load(ref)
      if (run?.status !== 'waiting') return
      for (const state of run.steps) if (state.status === 'waiting') state.status = 'stopped'
      run.status = 'stopped'
      run.endedAt = now()
      await this.save(run)
      await this.deps.runs.log(run, 'run stopped')
    })
  }

  /** Stops everything, but leaves each run marked as running so that the next launch goes on with it. */
  async close(): Promise<void> {
    const all = [...this.active.values()]
    for (const a of all) a.control.abort(CLOSING)
    await Promise.all(all.map((a) => a.done))
  }

  /** Whether a run is going right now: any, or one of this workflow. */
  isGoing(workflowId?: string): boolean {
    return [...this.active.values()].some((a) => !a.over && (!workflowId || a.run.workflowId === workflowId))
  }

  /** What the running steps are doing right now. */
  lives(): Live[] {
    return [...this.active.values()].flatMap((a) => [...a.going.values()].map((g) => structuredClone(g.live)))
  }

  /** Changes a step that waits for the person, then goes on. Steps in other branches may still be running meanwhile. */
  private goOn(ref: Ref, stepId: string, statuses: StepState['status'][], change: (run: Run, state: StepState) => Promise<void>): Promise<void> {
    return this.inTurn(ref, async () => {
      let active = this.active.get(runKey(ref))
      if (active?.over || active?.control.signal.aborted) {
        await active.done
        active = undefined
      }
      const run = active?.run ?? (await this.load(ref))
      const state = run.steps.find((s) => s.id === stepId)
      if (!state || !statuses.includes(state.status)) throw new Error(active ? 'This run is still going.' : 'This run has nothing to continue.')
      if (active) {
        return this.changing(active, async () => {
          await change(run, state)
          await this.save(run)
        })
      }
      // A run that was stopped goes on with everything that was stopped.
      for (const other of run.steps) if (other.status === 'stopped') Object.assign(other, { status: 'pending', interrupted: 0 })
      await change(run, state)
      this.work(run)
    })
  }

  /** Makes a change to a run in which steps are running. What starts next may depend on it, so nothing starts before it is done. */
  private async changing(active: Active, change: () => Promise<void>): Promise<void> {
    active.changes++
    try {
      await change()
    } finally {
      active.changes--
      active.wake()
    }
  }

  /** Does something with a run in which nothing runs. */
  private whileStill(ref: Ref, work: (run: Run) => Promise<void>): Promise<void> {
    return this.inTurn(ref, async () => {
      const active = this.active.get(runKey(ref))
      if (active && !active.over) throw new Error('This run is still going.')
      await active?.done
      await work(await this.load(ref))
    })
  }

  private async load(ref: Ref): Promise<Run> {
    const run = await this.deps.runs.load(ref)
    if (!run) throw new Error('This run is not in its folder any more.')
    return run
  }

  /** Makes sure that a run is only changed by one click at a time. */
  private inTurn(ref: Ref, work: () => Promise<void>): Promise<void> {
    const key = runKey(ref)
    const mine = (this.turns.get(key) ?? Promise.resolve()).then(work)
    const quiet = mine.catch(() => {}).then(() => void (this.turns.get(key) === quiet && this.turns.delete(key)))
    this.turns.set(key, quiet)
    return mine
  }

  private work(run: Run): void {
    const active: Active = { run, control: new AbortController(), going: new Map(), changes: 0, wake: () => {}, over: false, done: Promise.resolve() }
    this.active.set(runKey(run), active)
    active.done = this.steps(active)
      .catch(async (error) => {
        // The app itself failed. The other branches end first, because they change the run too.
        active.over = true
        active.control.abort(BROKEN)
        while (active.going.size || active.changes) await new Promise<void>((done) => (active.wake = done))
        await this.broken(run, error as Error)
      })
      .finally(() => this.active.delete(runKey(run)))
  }

  private async steps(active: Active): Promise<void> {
    const { run, control, going } = active
    const snapshot = await this.deps.runs.snapshot(run)
    run.status = 'running'
    delete run.endedAt
    await this.save(run)
    for (;;) {
      let news = false
      const woken = new Promise<void>((done) => {
        active.wake = () => {
          news = true
          done()
        }
      })
      if (active.problem) throw active.problem
      if ((await this.begin(active, snapshot)) || news) continue
      if (!going.size && !active.changes) break
      await woken
    }
    active.over = true
    if (control.signal.reason === CLOSING) return
    if (control.signal.aborted) {
      const next = due(run.steps)
      for (const state of run.steps) if (state.status === 'waiting' || (state.status === 'pending' && next.includes(state))) state.status = 'stopped'
    }
    run.status = (['stopped', 'waiting', 'failed'] as const).find((status) => run.steps.some((s) => s.status === status)) ?? 'done'
    if (run.status !== 'waiting') run.endedAt = now()
    await this.save(run)
    await this.deps.runs.log(run, `run ${run.status}`)
  }

  /**
   * Starts every model that can start now, and then does the next thing that needs none, such as asking the person. Only one of
   * those at a time, because the person or another branch may change the run while it is saved. Returns true if there was one.
   */
  private async begin(active: Active, snapshot: Snapshot): Promise<boolean> {
    const { run, control, going } = active
    if (active.changes) return false
    // A step that just ended is still being saved. It wakes this up when that is done.
    if (run.steps.some((s) => going.has(s.id) && s.status !== 'running')) return false
    const stopped = control.signal.aborted
    const next = due(run.steps)
    for (const state of next) if (state.type === 'ai' && state.status === 'pending' && !stopped) this.launch(active, snapshot, state)
    // After a stop, only branches that are over still come together, so that it is clear what comes next.
    const state = next.find((s) => s.type !== 'ai' && (s.status === 'running' || (s.status === 'pending' && !stopped)))
    if (!state) return false
    if (state.status === 'running') await this.join(run, state)
    else {
      state.startedAt = now()
      delete state.endedAt
      delete state.error
      if (state.type === 'condition') await this.ask(run, snapshot.workflow, state)
      else {
        state.status = state.type === 'approval' ? 'waiting' : 'running'
        await this.deps.runs.log(run, state.type === 'approval' ? 'waiting for approval' : 'branches started', { step: state.id })
      }
    }
    await this.save(run)
    return true
  }

  private launch(active: Active, snapshot: Snapshot, state: AiState): void {
    const { run, going } = active
    const step = snapshot.workflow.steps.find((s): s is AiStep => s.id === state.id && isAi(s))
    if (!step) throw new Error(`The step ${state.id} is missing from the copy of the workflow.`)
    // While one step changes the project folder, no other step works in it. This one starts when the other is done.
    const others = [...going.values()].map((g) => g.step)
    if (usesProject(step) && others.some((s) => changesProject(s) || (changesProject(step) && usesProject(s)))) return
    const live: Live = { workflowId: run.workflowId, runId: run.id, stepId: step.id, text: '', notice: '', asks: [] }
    const own: Going = { step, live, asks: new Map() }
    going.set(step.id, own)
    void this.step(active, own, snapshot, state)
      .catch((error) => {
        active.problem ??= error as Error
        Object.assign(state, { status: 'failed', error: (error as Error).message, endedAt: now() })
      })
      .finally(() => {
        clearTimeout(own.timer)
        going.delete(step.id)
        active.wake()
      })
  }

  /** Looks for the answer to the question of a condition. If there is none, the person answers. */
  private async ask(run: Run, workflow: Workflow, state: ConditionState): Promise<void> {
    const text = state.decides ? await this.deps.runs.read(run, state.shows) : null
    const branch = text === null ? null : answerIn(text, workflow, state.id)
    if (branch !== null) return this.take(run, state, branch, state.decides!)
    state.status = 'waiting'
    if (state.decides) {
      state.error = text === null ? `${state.shows} does not exist, because its step was skipped.` : `${state.shows} does not have one of the answers at its end.`
    }
    await this.deps.runs.log(run, 'waiting for an answer', { step: state.id, error: state.error })
  }

  /** Goes on in one branch of a condition. The steps in the others are left out. */
  private async take(run: Run, state: ConditionState, branch: string, by: string): Promise<void> {
    Object.assign(state, { status: 'running', chose: branch })
    delete state.error
    for (const other of state.branches) {
      if (other !== branch) for (const step of inside(run.steps, { step: state.id, branch: other })) step.status = 'skipped'
    }
    await this.deps.runs.log(run, 'question answered', { step: state.id, answer: branch, by })
  }

  /** Ends a step with branches, once they are all over. */
  private async join(run: Run, state: StepState): Promise<void> {
    if (!isBlock(state)) return
    Object.assign(state, { status: 'done', endedAt: now() })
    if (state.type === 'parallel') {
      const used = state.branches.map((branch) => ({ step: state.id, branch })).filter((place) => inPlace(run.steps, place).length)
      // If no branch found anything to do, there is nothing to bring together either.
      if (used.length && used.every((place) => run.steps.some((s) => s.nothing && samePlace(lineOf(run.steps, s), place)))) this.nothingLeft(run, state)
    }
    await this.deps.runs.log(run, 'branches done', { step: state.id })
  }

  /** Runs one step. Afterwards its state says how it ended. "pending" means that it has to run again after earlier steps. */
  private async step(active: Active, own: Going, snapshot: Snapshot, state: AiState): Promise<void> {
    const { workflow, general, memory, suggested } = snapshot
    const { run, control } = active
    const { step } = own
    const { runs } = this.deps

    const unfinished = state.startedAt !== undefined
    state.status = 'running'
    state.startedAt = now()
    delete state.endedAt
    delete state.error
    await this.save(run)
    await runs.log(run, 'step started', { step: step.id, model: state.model, effort: state.effort })
    this.tell(own)

    const clock = new Clock(step.limits.maxMinutes * this.minute)
    const broken = new AbortController()
    const signal = AbortSignal.any([control.signal, clock.signal, broken.signal])
    /** The tools that only read, each with what it said when it did not work. One that worked at least once has ''. */
    const reading = new Map<string, string>()
    const read = (title: string, problem: string): void => void (reading.get(title) === '' || reading.set(title, problem))
    let bench: Workbench | null = null
    try {
      const files = await this.files(run, workflow, step, state)
      const hooks = { ...this.hooks(run, own, state, clock, signal, broken), read }
      if (Object.keys(step.tools).length) {
        bench = await this.deps.prepare({ run, workflow, step, state, hooks })
        files.unshift(...bench.files)
      }
      const skills = skillsOf(workflow, step, snapshot.skills, state.tools)
      bench = withSkills(bench, skills.openable, (what) => {
        this.show(own, { notice: `Reading the skill ${what}` })
        void runs.log(run, 'skill opened', { step: step.id, skill: what })
      })
      if (step.asks) {
        if (!state.tools) throw new StepError(`${state.modelName} cannot ask you questions. Try this step with another model.`)
        bench = withQuestions(bench, step.name, {
          ask: async (question) => {
            // A step that got this far does not make the app close, so waiting here over several days is fine.
            state.interrupted = 0
            await this.save(run)
            return hooks.ask(question)
          },
          answers: () => state.answers,
          keep: async (answers) => {
            state.answers.push(...answers)
            await this.save(run)
          }
        })
      }
      const before = { again: state.again, changes: state.changes, answers: state.answers, unfinished, branch: run.project?.branch }
      const { system, prompt } = buildPrompt({ general, workflow, skills, memory, suggested }, step, files, before)
      await runs.write(run, `${step.id}/prompt.md`, promptText({ system, prompt }))
      const adapter = await this.deps.adapter(state)
      const answer = adapter.run({
        model: state.model,
        effort: state.effort,
        system,
        prompt,
        maxCostUsd: step.limits.maxCostUsd,
        signal,
        tools: bench,
        onText: (text) => this.show(own, { text: workflow.memory ? withoutSuggestions(text) : text, notice: '' }),
        onNotice: (notice) => this.show(own, { notice }),
        onCommand: async (command) => {
          state.commands++
          await this.save(run)
          await runs.log(run, 'command', { step: step.id, command: command.slice(0, 2000) })
        },
        onUsed: (used) => count(state, used),
        request: (work) => this.request(run, own, signal, work)
      })
      const whole = (await orGiveUp(answer, signal, this.minute / 12)).trim()
      const { text, facts } = workflow.memory ? takeSuggestions(whole) : { text: whole, facts: [] }
      if (!text) throw new StepError('The model returned an empty answer.')
      for (const file of (await bench?.finish()) ?? []) await runs.write(run, `${step.id}/${file.name}`, file.text)
      await runs.write(run, output(step), text + '\n')
      // Such a step looks for work. If it could not look, the run is not done, and the next one looks since the same time again.
      const blind = step.mayEnd && [...reading].find(([, problem]) => problem)
      if (blind) throw new StepError(`${blind[0]} did not work, so nobody knows whether there is something to do. ${blind[1]}`)
      this.suggest(run, step, facts, [...memory, ...suggested])
      await this.judge(active, step, state, text)
    } catch (error) {
      if (control.signal.reason === CLOSING) return
      if (control.signal.aborted) state.status = 'stopped'
      else {
        state.status = 'failed'
        state.error = clock.signal.aborted
          ? `Stopped after ${step.limits.maxMinutes} ${step.limits.maxMinutes === 1 ? 'minute' : 'minutes'}, the time limit of this step.`
          : (broken.signal.aborted ? broken.signal.reason : (error as Error).message)
      }
    } finally {
      clock.hold()
      await bench?.close().catch(() => {})
    }
    const status = state.status as StepState['status']
    if (status !== 'pending') state.endedAt = now()
    await this.save(run)
    await runs.log(run, status === 'pending' ? 'found problems' : `step ${status}`, { step: step.id, error: state.error, costUsd: state.costUsd })
  }

  /** The files a step reads. A step that was sent back also gets its earlier result and what has to change. */
  private async files(run: Run, workflow: Workflow, step: AiStep, state: AiState): Promise<PromptFile[]> {
    const known = filesBefore(workflow, step.id).map((f) => f.path)
    const wrong = step.reads.find((path) => !known.includes(path))
    if (wrong) throw new StepError(`No earlier step writes ${wrong}.`)
    const paths = [...step.reads, ...(state.again ? [state.again.result, ...state.again.notes] : [])]
    return Promise.all(paths.map(async (path) => ({ path, text: await this.deps.runs.read(run, path) })))
  }

  /** Keeps what a step wants to remember, for the person to decide. Leaves out what was there before. */
  private suggest(run: Run, step: AiStep, facts: string[], known: string[]): void {
    for (const text of facts) {
      if ([...known, ...run.suggestions.map((s) => s.text)].some((other) => sameNote(other, text))) continue
      run.suggestions.push({ id: String(run.suggestions.length + 1), step: step.name, text, status: 'open' })
    }
  }

  /** Decides what happens after a step. Most are simply done. A check can send the run back to an earlier step. */
  private async judge(active: Active, step: AiStep, state: AiState, text: string): Promise<void> {
    const { run } = active
    const { onFail } = step
    const result = verdict(text)
    if (!onFail) {
      state.status = 'done'
      if (step.mayEnd && result === 'nothing') this.nothingLeft(run, state)
      return
    }
    if (result !== 'pass' && result !== 'changes') {
      throw new StepError('The answer has no line "RESULT: PASS" or "RESULT: CHANGES NEEDED", so the app cannot tell whether the work is fine.')
    }
    state.failures = result === 'pass' ? 0 : state.failures + 1
    if (result === 'pass') state.status = 'done'
    else if (state.failures >= onFail.maxTimes) state.status = 'waiting'
    else await this.changing(active, () => this.back(run, onFail.goTo, state, step.name, [step.writes]))
  }

  /**
   * Ends the run after a step that found nothing to do, or only its branch when others run next to it. The later steps have
   * nothing to work on, so asking a model or the person would only cost time.
   */
  private nothingLeft(run: Run, state: StepState): void {
    const line = lineOf(run.steps, state)
    const here = (later: StepState): boolean => !line || around(run.steps, later).some((place) => samePlace(place, line))
    state.nothing = true
    for (const later of run.steps) if (later.status === 'pending' && comesBefore(run.steps, state, later) && here(later)) later.status = 'skipped'
    if (!line) run.idle = true
  }

  /**
   * Repeats the run from the step `goTo` up to `from`. What these steps wrote so far moves to a folder of its own first.
   * `notes` are the files of `from` that say what has to change.
   */
  private async back(run: Run, goTo: string, from: StepState, by: string, notes: string[]): Promise<void> {
    const { runs } = this.deps
    const target = run.steps.find((s) => s.id === goTo)
    if (target?.type !== 'ai' || !canGoBack(run.steps, from, target)) throw new StepError('The step to go back to is not in this run.')
    const files = from.type === 'ai' ? [...new Set([from.writes, ...notes])] : notes
    // What was asked in earlier rounds still counts.
    const earlier = target.again?.notes ?? []
    run.status = 'running'
    // Everything after the target that ran, or was left out by a condition. Branches that run next to it are not touched.
    const again = run.steps.filter((s) => s === target || (s.status !== 'pending' && comesBefore(run.steps, target, s)))
    const ran = again.filter((s) => s.startedAt !== undefined)
    for (const state of ran) await runs.archive(run, state.id, state.rounds + 1)
    for (const state of ran) state.rounds++
    for (const state of again) {
      state.status = 'pending'
      state.interrupted = 0
      for (const key of ['startedAt', 'endedAt', 'error', 'nothing'] as const) delete state[key]
      if (state.type === 'ai') delete state.again
      if (state.type === 'condition') delete state.chose
    }
    // The branches around the target may have been over already.
    for (const { step } of around(run.steps, target)) {
      const block = run.steps.find((s) => s.id === step)!
      block.status = 'running'
      delete block.endedAt
    }
    target.again = {
      by,
      result: `${target.id}/round-${target.rounds}/${target.writes}`,
      notes: [...new Set([...earlier, ...files.map((name) => `${from.id}/round-${from.rounds}/${name}`)])]
    }
    await runs.log(run, 'going back', { to: goTo, from: from.id, round: target.rounds })
    await this.save(run)
    for (const state of again) await runs.clear(run, state.id)
  }

  private hooks(run: Run, own: Going, state: AiState, clock: Clock, signal: AbortSignal, broken: AbortController): Omit<Hooks, 'read'> {
    const log = (event: string, details: Record<string, unknown>): Promise<void> => this.deps.runs.log(run, event, { step: state.id, ...details })
    return {
      signal,
      log,
      save: () => this.save(run),
      fail: (message) => broken.abort(message),
      notice: (notice) => this.show(own, { notice }),
      ask: async (question) => {
        if (question.canRepeat && state.allowed.includes(question.tool)) return { allow: true, always: true }
        const decision = await this.person(own, question, clock, signal)
        await log(decision.allow ? 'allowed by the person' : 'not allowed by the person', {
          tool: question.tool,
          title: question.title,
          reason: decision.allow ? undefined : decision.reason
        })
        if (decision.allow && decision.always && question.canRepeat) {
          state.allowed.push(question.tool)
          await this.save(run)
        }
        return decision
      },
      changing: async (title, detail) => {
        const change: Change = { at: now(), title, detail, status: 'sent' }
        state.changes.push(change)
        await this.save(run)
        return async (status) => {
          change.status = status
          await this.save(run)
        }
      }
    }
  }

  /** Waits for the person. The time limit of the step stands still meanwhile. */
  private person(own: Going, question: Omit<Ask, 'id'>, clock: Clock, signal: AbortSignal): Promise<Decision> {
    return new Promise((done, fail) => {
      if (signal.aborted) return fail(signal.reason)
      const id = String(++this.asked)
      const end = (): void => {
        signal.removeEventListener('abort', stopped)
        own.asks.delete(id)
        own.live.asks = own.live.asks.filter((a) => a.id !== id)
        if (!own.asks.size) clock.go()
        this.tell(own)
      }
      const stopped = (): void => {
        end()
        fail(signal.reason)
      }
      signal.addEventListener('abort', stopped, { once: true })
      own.asks.set(id, (decision) => {
        end()
        done(decision)
      })
      own.live.asks = [...own.live.asks, { id, ...question }]
      clock.hold()
      this.tell(own)
    })
  }

  private async request<T>(run: Run, own: Going, signal: AbortSignal, work: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        signal.throwIfAborted()
        return await work()
      } catch (error) {
        if (signal.aborted || !(error instanceof StepError) || !error.retry || attempt === ATTEMPTS) throw error
        this.show(own, { text: '', notice: `${error.message} Trying again, ${attempt + 1} of ${ATTEMPTS}.` })
        await this.deps.runs.log(run, 'connection problem', { step: own.step.id, error: error.message, attempt })
        await sleep((this.deps.pause ?? 5000) * attempt, undefined, { signal })
      }
    }
  }

  /** Sends new text to the screen at most ten times a second. */
  private show(own: Going, change: Partial<Live>): void {
    Object.assign(own.live, change)
    own.timer ??= setTimeout(() => {
      own.timer = undefined
      this.tell(own)
    }, 100)
  }

  private tell(own: Going): void {
    this.deps.live(structuredClone(own.live))
  }

  private async save(run: Run): Promise<void> {
    await this.deps.runs.save(run)
    this.deps.changed(structuredClone(run))
  }

  /** The app itself failed, for example because the disk is full. Shows that instead of hanging. */
  private async broken(run: Run, error: Error): Promise<void> {
    const step = due(run.steps).find((s) => s.status === 'running' || s.status === 'pending')
    if (step && !run.steps.some((s) => s.status === 'failed')) Object.assign(step, { status: 'failed', error: error.message, endedAt: now() })
    Object.assign(run, { status: 'failed', endedAt: now() })
    await this.deps.runs.save(run).catch(() => {})
    this.deps.changed(structuredClone(run))
  }
}

const now = (): string => new Date().toISOString()

/** What comes next: in every open branch, the first step that is not over. A step with branches counts while one of them is open. */
function due(steps: StepState[], place: Place = null): StepState[] {
  const next = inPlace(steps, place).find((s) => !isOver(s))
  if (!next) return []
  const open = isBlock(next) && next.status === 'running' ? next.branches.flatMap((branch) => due(steps, { step: next.id, branch })) : []
  return open.length ? open : [next]
}

function count(state: AiState, used: Used): void {
  // One part without a known price makes the whole sum unknown.
  state.costUsd = used.costUsd === null || state.costUsd === null ? null : (state.costUsd ?? 0) + used.costUsd
  state.inputTokens = (state.inputTokens ?? 0) + used.inputTokens
  state.outputTokens = (state.outputTokens ?? 0) + used.outputTokens
}

/** A time limit that can stand still. */
export class Clock {
  private readonly control = new AbortController()
  readonly signal = this.control.signal
  private timer: NodeJS.Timeout | undefined
  private since = 0
  private left: number

  constructor(private readonly limit: number) {
    this.left = limit
    this.go()
  }

  /** Gives the full time again. */
  restart(): void {
    const going = this.timer !== undefined
    this.hold()
    this.left = this.limit
    if (going) this.go()
  }

  go(): void {
    if (this.timer) return
    this.since = Date.now()
    this.timer = setTimeout(() => this.control.abort(), Math.max(0, this.left))
  }

  hold(): void {
    if (!this.timer) return
    clearTimeout(this.timer)
    this.timer = undefined
    this.left -= Date.now() - this.since
  }
}

/** An adapter ends by itself when asked to stop. If one hangs, Stop and closing the app still work after `wait` milliseconds. */
function orGiveUp<T>(work: Promise<T>, signal: AbortSignal, wait: number): Promise<T> {
  return new Promise((done, fail) => {
    work.then(done, fail)
    signal.addEventListener('abort', () => setTimeout(() => fail(signal.reason), wait), { once: true })
  })
}
