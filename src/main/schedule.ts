import type { Run } from '../shared/run'
import { nextStart, type ScheduleView } from '../shared/schedule'
import { activeSchedule, type StoredWorkflow } from '../shared/workflow'

interface Deps {
  workflows(): Promise<StoredWorkflow[]>
  /** The runs of one workflow, newest first. */
  runs(workflowId: string): Promise<Run[]>
  /** Why this workflow cannot run at the moment, or ''. */
  problem(workflow: StoredWorkflow): Promise<string>
  start(workflowId: string): Promise<unknown>
  changed(all: Record<string, ScheduleView>): void
  /** Called once for each new reason why a workflow cannot start. */
  failed(workflow: StoredWorkflow, problem: string): void
}

const LOOK_MS = 5000
/** Something outside a workflow can change too, such as a sign-in. */
const LOOK_CLOSELY_MS = 60_000
/** After this many failed runs in a row, more of the same would only cost money. So the next one waits 1 hour, then 2, 4, 8, 16 and 24. */
const MAX_FAILED = 3
const MINUTE = 60_000

/** Starts workflows at their time, as long as the app is running. */
export class Scheduler {
  private views: Record<string, ScheduleView> = {}
  /** When a start did not work, so that it is not tried again before the next time. */
  private readonly tried = new Map<string, { at: string; problem: string }>()
  private readonly told = new Map<string, string>()
  private timer: NodeJS.Timeout | undefined
  private stale = true
  private ended = false
  private looked = 0
  private quietUntil = 0
  private last: Promise<void> = Promise.resolve()

  constructor(
    private readonly deps: Deps,
    private readonly now: () => Date = () => new Date()
  ) {}

  /** Nothing starts before this, so that runs from last time can go on first. */
  begin(): Promise<void> {
    this.timer ??= setInterval(() => void this.look(), LOOK_MS)
    return this.refresh()
  }

  /** For good, because the app closes. Resolves when nothing is read any more. */
  end(): Promise<void> {
    clearInterval(this.timer)
    this.timer = undefined
    this.ended = true
    return this.last
  }

  /** Waits a little, for example because the computer just woke up and has no network yet. */
  pause(ms: number): void {
    this.quietUntil = this.now().getTime() + ms
  }

  view = (): Record<string, ScheduleView> => this.views

  /** Call this when a workflow or a run has changed. */
  refresh(): Promise<void> {
    this.stale = true
    return this.look()
  }

  /** Starts what is due. Reads the files only when something can have changed, because this happens every few seconds. */
  look(): Promise<void> {
    if (!this.ended) this.last = this.last.then(() => this.check()).catch(() => {}) // A file that cannot be read shows up on the page.
    return this.last
  }

  private async check(): Promise<void> {
    const now = this.now()
    const due = Object.values(this.views).some((v) => v.next && new Date(v.next) <= now)
    if (!this.stale && !due && now.getTime() - this.looked < LOOK_CLOSELY_MS) return
    this.stale = false
    this.looked = now.getTime()
    const views: Record<string, ScheduleView> = {}
    for (const workflow of await this.deps.workflows()) {
      const view = await this.one(workflow, now)
      if (view) views[workflow.id] = view
      else for (const map of [this.tried, this.told]) map.delete(workflow.id)
    }
    const same = JSON.stringify(views) === JSON.stringify(this.views)
    this.views = views
    if (!same) this.deps.changed(views)
  }

  private async one(workflow: StoredWorkflow, now: Date): Promise<ScheduleView | null> {
    const timing = activeSchedule(workflow)
    if (!timing) return null
    const { since } = timing
    const runs = await this.deps.runs(workflow.id)
    const mine = runs.filter((r) => r.by === 'schedule' && r.startedAt >= since)
    const failed = [...mine.map((r) => r.status), 'end'].findIndex((status) => status !== 'failed')
    const tired = failed >= MAX_FAILED
    // A run starts a little after its time, so one minute less than that.
    const rest = tired ? (Math.min(2 ** (failed - MAX_FAILED), 24) * 60 - 1) * MINUTE : 0
    const tried = this.tried.get(workflow.id)
    const last = [since, mine[0]?.startedAt ?? '', tried?.at ?? ''].sort().at(-1)!
    const due = nextStart(timing, new Date(new Date(last).getTime() + rest))
    const missing = await this.deps.problem(workflow)
    const problem =
      missing || (tried?.at === last ? tried.problem : '') || (tired ? `The last ${failed} runs could not finish, so the next one starts later than usual. Look under Runs for the reason.` : '')
    if (due > now || !this.timer || now.getTime() < this.quietUntil) return { next: due.toISOString(), problem }
    // Times that were missed meanwhile count as one.
    if (runs.some((r) => r.status === 'waiting')) return { next: null, problem: 'A run is still waiting for you. The next one starts after that.' }
    if (runs.some((r) => r.status === 'running')) return { next: null, problem: '' }
    const next = nextStart(timing, now).toISOString()
    try {
      if (missing) throw new Error(missing)
      await this.deps.start(workflow.id)
      this.told.delete(workflow.id)
      return { next, problem: '' }
    } catch (error) {
      const { message } = error as Error
      this.tried.set(workflow.id, { at: now.toISOString(), problem: missing ? '' : message })
      if (message !== this.told.get(workflow.id)) this.deps.failed(workflow, message)
      this.told.set(workflow.id, message)
      return { next, problem: message }
    }
  }
}
