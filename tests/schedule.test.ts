import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { Scheduler } from '../src/main/schedule'
import type { Run } from '../src/shared/run'
import { nextStart, timesText, timingText } from '../src/shared/schedule'
import { skillNameProblem, skillsFor } from '../src/shared/skill'
import { START_FILE, activeSchedule, addStep, filesBefore, isAi, setStart, workflowProblem, type Start, type StoredWorkflow, type Workflow } from '../src/shared/workflow'

const at = (text: string): Date => new Date(`2026-12-28T${text}`)
const every = (every: '5 minutes' | '15 minutes' | '1 hour' | '1 day', time = '08:00') => ({ every, at: time })
const flow = (start: Start): Workflow =>
  addStep({ name: 'W', instructions: '', folder: '', skills: [], memory: false, start, steps: [] }, { in: null, after: null }, { connection: 'c', model: 'm', effort: null }).workflow

describe('a schedule', () => {
  it('follows the clock', () => {
    expect(nextStart(every('5 minutes'), at('09:03:20'))).toEqual(at('09:05:00'))
    expect(nextStart(every('15 minutes'), at('09:15:00'))).toEqual(at('09:30:00'))
    expect(nextStart(every('15 minutes'), at('23:50:00'))).toEqual(new Date('2026-12-29T00:00:00'))
    expect(nextStart(every('1 hour'), at('09:59:59'))).toEqual(at('10:00:00'))
    expect(nextStart(every('1 day'), at('07:00:00'))).toEqual(at('08:00:00'))
    expect(nextStart(every('1 day'), at('08:00:00'))).toEqual(new Date('2026-12-29T08:00:00'))
    expect([timingText(every('1 day')), timingText(every('1 hour')), timingText(every('5 minutes'))]).toEqual(['every day at 08:00', 'every hour', 'every 5 minutes'])
  })
  it('tells the steps since when they have to look', () => {
    const text = timesText(at('09:30:00'), at('09:15:00'), true)
    expect(text).toMatch(/Monday, 28 December 2026, 09:30 \(UTC[+-]\d\d:\d\d\)\nStarted by the schedule\./)
    expect(text).toContain(`In seconds, for search tools that want that: ${at('09:15:00').getTime() / 1000}\n`)
    expect(text).toContain(`The same time in UTC: ${at('09:15:00').toISOString().slice(0, 19)}Z\n`)
    expect(timesText(at('09:30:00'), null, false)).toContain('24 hours ago')
  })
  it('gives the first step the times, and is off until someone turns it on', () => {
    const manual = flow({ type: 'manual', fields: [] })
    const start: Start = { type: 'schedule', every: '1 hour', at: '08:00', since: null }
    const planned = setStart(manual, start)
    expect(filesBefore(planned, planned.steps[0]!.id).map((f) => f.path)).toEqual([START_FILE])
    expect(planned.steps.filter(isAi)[0]!.reads).toEqual([START_FILE])
    expect(setStart(planned, manual.start).steps.filter(isAi)[0]!.reads).toEqual([])
    expect(activeSchedule(planned)).toBeNull()
    expect(activeSchedule({ start: { ...start, since: 'now' } })).toMatchObject({ every: '1 hour', since: 'now' })
  })
})

describe('skills', () => {
  it('have names that every program accepts', () => {
    expect(['email-tone', 'a1'].map(skillNameProblem)).toEqual(['', ''])
    for (const bad of ['', 'Email', 'a--b', '-a', 'a b', '../x', 'con', 'x'.repeat(65)]) expect(skillNameProblem(bad)).not.toBe('')
  })
  it('of a workflow come before shared ones, and a missing one is a problem', () => {
    const skills = [{ name: 'tone', owner: '' }, { name: 'plan', owner: '' }, { name: 'tone', owner: 'mine' }, { name: 'x', owner: 'other' }]
    expect(skillsFor(skills, 'mine')).toEqual([skills[2], skills[1]])
    const workflow = { ...flow({ type: 'manual', fields: [] }), skills: ['tone'] }
    expect(workflowProblem(workflow, { connections: [], services: [], skills: [] })?.text).toContain('There is no skill called tone')
  })
})

describe('the scheduler', () => {
  const START = '2026-12-28T06:03:00.000Z'
  let now: Date
  let runs: Run[]
  let started: string[]
  let problem: string
  let missing: string
  let told: string[]
  let workflow: StoredWorkflow
  let scheduler: Scheduler
  const later = (minutes: number): string => new Date(new Date(START).getTime() + minutes * 60_000).toISOString()
  const run = (at: string, status: Run['status'], by: Run['by'] = 'schedule'): Run =>
    ({ version: 1, id: at, workflowId: 'w', name: 'W', startedAt: at, status, by, suggestions: [], steps: [] })
  /** Lets the time pass. */
  const at = async (minutes: number): Promise<void> => {
    now = new Date(later(minutes))
    await scheduler.look()
  }
  beforeEach(() => {
    now = new Date(START)
    runs = []
    started = []
    told = []
    problem = missing = ''
    workflow = { id: 'w', ...flow({ type: 'schedule', every: '15 minutes', at: '08:00', since: START }) }
    scheduler = new Scheduler(
      {
        workflows: async () => [workflow],
        runs: async () => runs,
        problem: async () => missing,
        async start(id) {
          if (problem) throw new Error(problem)
          started.push(`${id} ${now.toISOString().slice(11, 16)}`)
          runs = [run(now.toISOString(), 'done'), ...runs]
        },
        changed: () => {},
        failed: (_w, text) => void told.push(text)
      },
      () => now
    )
    return scheduler.begin()
  })
  afterEach(() => scheduler.end())

  it('does not look at anything any more once the app closes', async () => {
    const before = scheduler.view()
    expect(before).toHaveProperty('w')
    await scheduler.end()
    workflow = { ...workflow, start: { type: 'manual', fields: [] } }
    await scheduler.refresh()
    await at(20)
    expect([scheduler.view(), started]).toEqual([before, []])
  })
  it('starts at each time, and counts missed times as one', async () => {
    await at(1)
    expect(scheduler.view()).toEqual({ w: { next: later(12), problem: '' } })
    for (const minutes of [11, 12, 13, 20, 27.1, 200, 201]) await at(minutes)
    expect(started).toEqual(['w 06:15', 'w 06:30', 'w 09:23'])
    expect(scheduler.view().w!.next).toBe(later(207))
  })
  it('never starts a second run while one goes on or waits for the person', async () => {
    await at(1)
    for (const status of ['running', 'waiting'] as const) {
      runs = [run(START, status, 'person')]
      await scheduler.refresh()
      await at(40)
      expect(started).toEqual([])
    }
    expect(scheduler.view().w).toEqual({ next: null, problem: 'A run is still waiting for you. The next one starts after that.' })
    runs = [run(START, 'done', 'person')]
    await scheduler.refresh()
    expect(started).toHaveLength(1)
  })
  it('says once why it cannot start, and tries again the next time', async () => {
    problem = 'Sign in to Gmail first.'
    for (const minutes of [12, 13, 14, 27]) await at(minutes)
    expect(told).toEqual([problem])
    expect(scheduler.view().w).toEqual({ next: later(42), problem })
    problem = ''
    await at(43)
    expect(started).toEqual(['w 06:46'])
    expect(scheduler.view().w!.problem).toBe('')
  })
  it('shows what is missing before the time comes, and until it is there again', async () => {
    missing = 'Think: Pick a model.'
    await scheduler.refresh()
    expect([scheduler.view().w, told]).toEqual([{ next: later(12), problem: missing }, []])
    await at(12)
    await at(27)
    expect([started, told]).toEqual([[], [missing]])
    missing = ''
    await at(28.5) // It looks again every minute, without anyone telling it.
    expect(scheduler.view().w).toEqual({ next: later(42), problem: '' })
    await at(42)
    expect(started).toHaveLength(1)
  })
  it('waits longer and longer after failed runs, but never more than a day', async () => {
    /** When it starts next after these failed runs, newest first. All in minutes after START. */
    const after = async (...times: number[]): Promise<number> => {
      runs = times.map((minutes) => run(later(minutes + 0.1), 'failed')) // A run starts a little after its time.
      now = new Date(later(times[0]! + 1))
      await scheduler.refresh()
      return (new Date(scheduler.view().w!.next!).getTime() - new Date(START).getTime()) / 60_000
    }
    expect([await after(27, 12), scheduler.view().w!.problem]).toEqual([42, ''])
    expect(await after(42, 27, 12)).toBe(102)
    expect(scheduler.view().w!.problem).toContain('The last 3 runs could not finish, so the next one starts later than usual.')
    expect(await after(102, 42, 27, 12)).toBe(222)
    expect(await after(...Array.from({ length: 12 }, (_, i) => 1002 - i * 15))).toBe(1002 + 24 * 60)
  })
  it('keeps the time of a daily schedule after failed runs', async () => {
    workflow = { ...workflow, start: { type: 'schedule', every: '1 day', at: '08:00', since: '2026-01-01T00:00:00.000Z' } }
    runs = [28, 27, 26, 25, 24, 23, 22, 21, 20].map((day) => run(new Date(`2026-12-${day}T08:00:03`).toISOString(), 'failed'))
    now = new Date('2026-12-28T08:01:00')
    await scheduler.refresh()
    expect(scheduler.view().w!.next).toBe(new Date('2026-12-29T08:00:00').toISOString())
  })
  it('starts as usual after a run that worked, or when it is turned on again', async () => {
    runs = [run(later(42), 'failed'), run(later(27), 'failed'), run(later(12), 'failed')]
    await at(60)
    expect(started).toEqual([])
    await at(102)
    expect(started).toEqual(['w 07:45'])
    expect(scheduler.view().w).toEqual({ next: later(117), problem: '' })
    runs = runs.slice(1)
    workflow = { ...workflow, start: { type: 'schedule', every: '15 minutes', at: '08:00', since: later(103) } }
    await scheduler.refresh()
    expect(scheduler.view().w).toEqual({ next: later(117), problem: '' })
  })
  it('does nothing while it is off, and waits a moment after the computer woke up', async () => {
    scheduler.pause(60 * 60_000)
    await at(30)
    expect(started).toEqual([])
    await at(61)
    expect(started).toHaveLength(1)
    workflow = { ...workflow, start: { type: 'schedule', every: '15 minutes', at: '08:00', since: null } }
    await scheduler.refresh()
    await at(500)
    expect(started).toHaveLength(1)
    expect(scheduler.view()).toEqual({})
  })
})
