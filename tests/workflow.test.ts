import { describe, expect, it } from 'vitest'
import type { ConnectionView } from '../src/shared/connection'
import { inPlace, isBlock, spots, type Place } from '../src/shared/flow'
import { PROJECT_TOOLS, toolTitle, words, type ServiceView } from '../src/shared/tool'
import {
  START_FILE, Workflow, addBranch, addStep, aiBefore, backTo, editStep, fileNameProblem, filesBefore, isAi, matchIdToName, moveStep,
  output, removeBranch, removeStep, renameBranch, renameOutput, setStart, setTools, setType, slug, stepProblem, unique,
  type AiStep, type ApprovalStep, type Step
} from '../src/shared/workflow'
import { PICK as pick, dice, workflowOf } from './flows'

const build = (...names: string[]): Workflow => workflowOf(names)
const empty = build()
const reads = (w: Workflow): Record<string, string[]> => Object.fromEntries(w.steps.filter(isAi).map((s) => [s.id, s.reads]))

describe('names', () => {
  it('makes tool names readable', () => {
    expect(words('getJiraIssue')).toBe('Get jira issue')
    expect(words('getJiraIssue', 'Jira Atlassian JQL')).toBe('Get Jira issue')
    expect(words('searchJiraIssuesUsingJql', 'Jira Atlassian JQL')).toBe('Search Jira issues using JQL')
    expect(words('send_mail.now')).toBe('Send mail now')
    expect(words('__')).toBe('__')
    // Also for a tool of a service that is not connected here.
    expect(toolTitle([], 'jira.transitionJiraIssue')).toBe('Jira: Transition Jira issue')
  })

  it('makes folder names that Windows accepts, in any language', () => {
    expect(slug('Write plan!', 'x')).toBe('write-plan')
    expect(slug('  حلل التكت  ', 'x')).toBe('حلل-التكت')
    expect(slug('../../etc', 'x')).toBe('etc')
    expect(slug('CON', 'x')).toBe('con-1')
    expect(slug('Start', 'x')).toBe('start-1')
    expect(slug('???', 'step')).toBe('step')
    expect([...slug('a'.repeat(39) + '😀b', 'x')].length).toBeLessThanOrEqual(40)
  })
  it('counts upper and lower case as the same name', () => {
    expect(unique('Plan', ['plan', 'Plan 2'])).toBe('Plan 3')
  })
  it('refuses file names that could leave the folder or break it', () => {
    for (const bad of ['', '../x.md', 'a/b.md', 'a\\b.md', 'C:x', '..', '.md', 'x.', 'nul.md', 'Prompt.md', 'a'.repeat(81)]) {
      expect(fileNameProblem(bad), bad).not.toBe('')
    }
    for (const good of ['plan.md', 'خطة.md', 'my plan 2.txt']) expect(fileNameProblem(good), good).toBe('')
  })
})

describe('editing', () => {
  it('links each new step to the file before it', () => {
    const w = build('Analyze', 'Plan')
    expect(reads(w)).toEqual({ analyze: [START_FILE], plan: ['analyze/analyze.md'] })
  })
  it('passes the file of an inserted step on to the next one', () => {
    const { workflow } = addStep(build('Analyze', 'Plan'), { in: null, after: 'analyze' }, pick)
    expect(reads(workflow).plan).toEqual(['analyze/analyze.md', 'new-step/new-step.md'])
  })
  it('keeps the chain when a step in the middle is deleted', () => {
    expect(reads(removeStep(build('A', 'B', 'C'), 'b'))).toEqual({ a: [START_FILE], c: ['a/a.md'] })
  })
  it('never lets a step read a later one after a move', () => {
    const w = moveStep(build('A', 'B', 'C'), 'c', -1)
    expect(w.steps.map((s) => s.id)).toEqual(['a', 'c', 'b'])
    expect(reads(w)).toEqual({ a: [START_FILE], c: ['a/a.md'], b: ['a/a.md'] })
    expect(moveStep(w, 'a', -1)).toBe(w)
  })
  it('follows a new output name and a new step name', () => {
    let w = renameOutput(build('A', 'B'), 'a', 'analysis.md')
    expect(reads(w).b).toEqual(['a/analysis.md'])
    const renamed = matchIdToName(editStep(w, 'a', { name: 'Read ticket' }), 'a')
    expect(renamed.id).toBe('read-ticket')
    expect(reads(renamed.workflow).b).toEqual(['read-ticket/analysis.md'])
  })
  it('connects the start question to the first step', () => {
    const none = setStart(build('A', 'B'), { type: 'manual', fields: [] })
    expect(reads(none)).toEqual({ a: [], b: ['a/a.md'] })
    expect(reads(setStart(none, { type: 'manual', fields: ['Email'] }))).toEqual({ a: [START_FILE], b: ['a/a.md'] })
  })
  it('makes an approval out of a step, and a step out of an approval', () => {
    const w = setType(addStep(build('Plan'), { in: null, after: 'plan' }, pick).workflow, 'new-step', 'approval', pick)
    expect(w.steps[1]).toEqual({ id: 'new-step', type: 'approval', name: 'Approve plan', in: null, shows: 'plan/plan.md', onReject: 'plan' })
    // A step after an approval reads the file that was approved.
    const more = addStep(w, { in: null, after: 'new-step' }, pick).workflow
    expect(reads(more)['new-step-2']).toEqual(['plan/plan.md'])
    expect(setType(more, 'new-step', 'ai', pick).steps[1]).toMatchObject({ type: 'ai', name: 'New step 2', reads: ['plan/plan.md'] })
    // A name that someone typed stays, and later steps do not keep a file that is gone.
    const typed = setType(build('A', 'Check it', 'C'), 'check-it', 'approval', pick)
    expect(typed.steps[1]!.name).toBe('Check it')
    expect(reads(typed).c).toEqual(['a/a.md'])
  })
  it('keeps the way back right when steps move, get a new name or go away', () => {
    let w = setType(build('Plan', 'Look', 'Build', 'Review'), 'look', 'approval', pick)
    w = editStep(w, 'review', { onFail: { goTo: 'build', maxTimes: 3 } })
    w = matchIdToName(editStep(w, 'plan', { name: 'Make a plan' }), 'plan').workflow
    w = matchIdToName(editStep(w, 'build', { name: 'Write code' }), 'build').workflow
    expect(w.steps[1]).toMatchObject({ shows: 'make-a-plan/make-a-plan.md', onReject: 'make-a-plan' })
    expect((w.steps[3] as AiStep).onFail).toEqual({ goTo: 'write-code', maxTimes: 3 })
    w = renameOutput(w, 'make-a-plan', 'plan.md')
    expect((w.steps[1] as ApprovalStep).shows).toBe('make-a-plan/plan.md')
    const less = removeStep(w, 'write-code')
    expect((less.steps[2] as AiStep).onFail).toEqual({ goTo: 'make-a-plan', maxTimes: 3 })
    expect((moveStep(removeStep(less, 'look'), 'review', -1).steps[0] as AiStep).onFail).toBeNull()
  })
  it('offers the changes of a step that works on the project, as long as it does', () => {
    let w = setTools(build('Build', 'Review'), 'build', { 'project.edit': 'allow' })
    expect(filesBefore(w, 'review').map((f) => f.path)).toEqual([START_FILE, 'build/build.md', 'build/changes.diff'])
    w = editStep(w, 'review', { reads: ['build/changes.diff'] })
    w = matchIdToName(editStep(w, 'build', { name: 'Code' }), 'build').workflow
    expect(reads(w).review).toEqual(['code/changes.diff'])
    expect(reads(setTools(w, 'code', { 'project.read': 'allow' })).review).toEqual(['code/code.md'])
  })
  it('stays valid through 3000 random edits', () => {
    const random = dice(7)
    const one = <T>(list: T[]): T | undefined => list[random(Math.max(1, list.length))]
    /** Goes through the steps the way a run does, and returns which steps are over when each of them starts. */
    function before(w: Workflow): Map<string, string[]> {
      const found = new Map<string, string[]>()
      const walk = (place: Place, over: string[]): string[] => {
        for (const s of inPlace(w.steps, place)) {
          found.set(s.id, over)
          over = [...over, s.id, ...(isBlock(s) ? s.branches.flatMap((branch) => walk({ step: s.id, branch }, over).filter((id) => !over.includes(id))) : [])]
        }
        return over
      }
      walk(null, [])
      return found
    }
    const kinds: Step['type'][] = ['ai', 'approval', 'parallel', 'condition']
    const seen = { deep: 0, blocks: 0, back: 0, decided: 0 }
    let w = empty
    for (let i = 0; i < 3000; i++) {
      const step = one(w.steps)
      const id = step?.id ?? ''
      const branch = step && isBlock(step) ? one(step.branches)! : ''
      const act = random(14)
      if (act <= 2 && w.steps.length < 14) w = addStep(w, one(spots(w.steps))!, pick).workflow
      else if (act === 3 && random(2)) w = removeStep(w, id)
      else if (act === 4) w = moveStep(w, id, random(2) ? 1 : -1)
      else if (act === 5) w = renameOutput(w, id, `f${random(5)}.md`)
      else if (act === 6 && step) w = matchIdToName(editStep(w, id, { name: `Step ${random(4)}` }), id).workflow
      else if (act === 7) w = setStart(w, { type: 'manual', fields: random(2) ? ['Q'] : [] })
      else if (act <= 9) w = setType(w, id, one(kinds)!, pick)
      else if (act === 10 && step?.type === 'ai') w = setTools(w, id, random(2) ? { 'project.edit': 'ask' } : {})
      else if (act === 11) w = renameBranch(w, id, branch, `Way ${random(4)}`)
      else if (act === 12) w = random(2) ? addBranch(w, id) : removeBranch(w, id, branch)
      else if (step?.type === 'ai' && backTo(w, id).length) w = editStep(w, id, { onFail: { goTo: one(backTo(w, id))!.id, maxTimes: 3 } })
      const valid = Workflow.safeParse(w)
      expect(valid.success, valid.error?.message).toBe(true)
      const over = before(w)
      expect(over.size).toBe(w.steps.length)
      for (const s of w.steps) {
        const files = filesBefore(w, s.id).map((f) => f.path)
        const earlier = aiBefore(w, s.id).map((x) => x.id)
        const targets = backTo(w, s.id).map((x) => x.id)
        expect(earlier).toEqual(over.get(s.id)!.filter((x) => isAi(w.steps.find((y) => y.id === x)!)))
        expect(earlier).toEqual(expect.arrayContaining(targets))
        if (s.in?.step && w.steps.find((x) => x.id === s.in!.step)!.in) seen.deep++
        if (isBlock(s)) seen.blocks++
        if (isAi(s)) {
          expect(files).toEqual(expect.arrayContaining(s.reads))
          expect(new Set(s.reads).size).toBe(s.reads.length)
          if (s.onFail) seen.back++, expect(targets).toContain(s.onFail.goTo)
        } else if (s.type === 'approval') {
          if (earlier.length) expect(files).toContain(s.shows)
          else expect(s.shows).toBeNull()
          if (targets.length) expect(targets).toContain(s.onReject)
          else expect(s.onReject).toBeNull()
        } else if (s.type === 'condition' && s.decides) seen.decided++, expect(earlier).toContain(s.decides)
      }
    }
    // The random edits really built what this test is about.
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(300)
  })
})

describe('what stops a step from running', () => {
  const connection: ConnectionView = {
    id: 'c', name: 'Claude', provider: 'claude', signIn: 'key', ready: true,
    models: [{ id: 'm', name: 'Model M', efforts: ['low', 'high'] }, { id: 'plain', name: 'Plain', efforts: [] }]
  }
  const project: ServiceView = { id: 'project', name: 'Project folder', signIn: 'none', tools: PROJECT_TOOLS, ready: true }
  const mail: ServiceView = {
    id: 'mail', name: 'Mail', signIn: 'browser', ready: true,
    tools: [
      { name: 'send', title: 'Send', description: '', reads: false, rule: 'ask' },
      { name: 'delete', title: 'Delete', description: '', reads: false, rule: 'block' }
    ]
  }
  const w = build('A')
  const problem = (change: object, c = connection, services = [project, mail]): string =>
    stepProblem(w, { ...w.steps[0]!, ...change } as AiStep, { connections: [c], services, skills: [] })?.text ?? ''
  it('explains each problem', () => {
    expect(problem({})).toBe('')
    expect(problem({ connection: 'gone' })).toBe('Pick a connection.')
    expect(problem({}, { ...connection, ready: false })).toContain('Sign in to Claude')
    expect(problem({ model: 'x-9' })).toContain('x-9 is not available on Claude')
    expect(problem({ effort: 'max' })).toBe('Model M has no max level. Pick one of these.')
    expect(problem({ model: 'plain', effort: null })).toBe('')
    expect(problem({ instructions: ' ' })).toBe('Write instructions for this step.')
    expect(problem({ reads: ['ghost/x.md'] })).toContain('No earlier step writes ghost/x.md')
  })
  it('explains what is wrong with its tools', () => {
    expect(problem({ tools: { 'mail.send': 'ask' } })).toBe('')
    expect(problem({ tools: { 'jira.getJiraIssue': 'allow' } })).toBe('Connect Jira on the Tools screen, or remove its tools here.')
    expect(problem({ tools: { 'mail.send': 'ask' } }, connection, [{ ...mail, ready: false }])).toContain('Sign in to Mail')
    expect(problem({ tools: { 'mail.forward': 'ask' } })).toBe('Mail has no tool called forward. Remove it here.')
    expect(problem({ tools: { 'mail.delete': 'allow' } })).toContain('"Delete" is blocked on the Tools screen')
    const weak = { ...connection, models: [{ ...connection.models[0]!, tools: false }] }
    expect(problem({ tools: { 'mail.send': 'ask' } }, weak)).toContain('Model M cannot use tools')
    expect(problem({}, weak)).toBe('')
  })
  it('explains what is wrong with a step that works on a project', () => {
    const tools = { 'project.edit': 'allow' }
    expect(problem({ tools })).toContain('Pick the project folder')
    const at = { ...w, folder: 'C:/code' }
    const setup = { connections: [connection], services: [project], skills: [] }
    expect(stepProblem(at, { ...(at.steps[0] as AiStep), tools: { 'project.edit': 'allow' } }, setup)).toBeNull()
    expect(stepProblem(at, { ...(at.steps[0] as AiStep), tools: { 'project.edit': 'allow' }, writes: 'Changes.diff' }, setup)?.text).toContain('Pick another name')
  })
  it('explains an approval or a check that leads nowhere', () => {
    const setup = { connections: [connection], services: [project], skills: [] }
    const lonely = setType(build('A'), 'a', 'approval', pick)
    expect(stepProblem(lonely, lonely.steps[0]!, setup)?.text).toBe('Pick the file to show you.')
    const two = setType(build('A', 'B'), 'b', 'approval', pick)
    expect(stepProblem(two, two.steps[1]!, setup)).toBeNull()
    expect(stepProblem(two, { ...(two.steps[1] as ApprovalStep), shows: 'x/y.md' }, setup)?.text).toContain('No earlier step writes x/y.md')
    expect(stepProblem(two, { ...(two.steps[1] as ApprovalStep), onReject: null }, setup)?.text).toBe('Pick the step to repeat from.')
    expect(problem({ onFail: { goTo: 'later', maxTimes: 3 } })).toBe('Pick an earlier step to go back to.')
  })
  it('lists the files a step may read', () => {
    const two = build('A', 'B')
    expect(filesBefore(two, 'b').map((f) => f.path)).toEqual([START_FILE, output(two.steps[0] as AiStep)])
  })
})
