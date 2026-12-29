import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ImportChoices } from '../src/shared/api'
import type { Connection } from '../src/shared/connection'
import { onlyReads } from '../src/gateway/presets'
import type { Run } from '../src/shared/run'
import { PROJECT_TOOLS, type ServiceView } from '../src/shared/tool'
import { addStep, editStep, isAi, matchIdToName, removeStep, setTools, setType, type AiStep, type Workflow } from '../src/shared/workflow'
import { applyImport, exportText, findKey, fromTemplate, previewImport, readBundle, skillsToExport, type FullSkill, type Local } from '../src/store/bundle'
import { save } from '../src/store/files'
import { RunStore } from '../src/store/runs'
import { TEMPLATES } from '../src/store/templates'
import { WorkflowStore } from '../src/store/workflows'
import { atEnd, condition, parallel, workflowOf } from './flows'

const flow = (name = 'Jira ticket'): Workflow => {
  let w: Workflow = { name, instructions: 'الهدف: Goal', folder: '', skills: [], memory: false, start: { type: 'manual', fields: ['Ticket'] }, steps: [] }
  for (const [step, connection, model] of [['Analyze', 'claude-code', 'claude-opus-5-6'], ['Write plan', 'deepseek', 'deepseek-v4-pro']] as const) {
    const added = addStep(w, atEnd(w), { connection, model, effort: 'high' })
    w = matchIdToName(editStep(added.workflow, added.id, { name: step, instructions: `Do ${step}` }), added.id).workflow
  }
  return w
}
const claude: Connection = { id: 'claude-code', name: 'Claude Code', provider: 'claude', signIn: 'plan', account: 'Claude Pro plan', models: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', efforts: ['high'] }] }
const deepseek: Connection = { id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', signIn: 'key', models: [] }
const local: Connection = { id: 'ollama', name: 'Ollama', provider: 'local', signIn: 'url', address: 'http://localhost:11434', models: [] }

const project: ServiceView = { id: 'project', name: 'Project folder', signIn: 'none', tools: PROJECT_TOOLS, ready: true }
const mail: ServiceView = {
  id: 'mail', name: 'Mail', signIn: 'none', ready: true,
  tools: [
    { name: 'list', title: 'List mails', description: '', reads: true, rule: 'allow' },
    { name: 'send', title: 'Send', description: '', reads: false, rule: 'allow' }
  ]
}
const here = (o: Partial<Local> = {}): Local => {
  const services = o.services ?? [project]
  return { workflows: [], connections: [], services, skills: [], reads: (ref) => onlyReads(services, ref), ...o }
}
/** Analyze, Write plan, an approval, Build (in a project), Review (sends back to Build). */
const long = (): Workflow => {
  const pick = { connection: 'claude-code', model: 'claude-opus-5-6', effort: 'high' }
  let w = flow('Long')
  for (const name of ['Approve plan', 'Build', 'Review']) {
    const added = addStep(w, atEnd(w), pick)
    const typed = name === 'Approve plan' ? setType(added.workflow, added.id, 'approval', pick) : editStep(added.workflow, added.id, { instructions: `Do ${name}` })
    w = matchIdToName(editStep(typed, added.id, { name }), added.id).workflow
  }
  w = setTools(w, 'build', { 'project.read': 'allow', 'project.edit': 'allow', 'jira.getJiraIssue': 'allow', 'jira.editJiraIssue': 'allow' })
  return editStep(w, 'review', { reads: ['build/build.md', 'build/changes.diff'], onFail: { goTo: 'build', maxTimes: 3 } })
}
/** Sort, a question about its file, and two branches that run at the same time inside one of the answers. */
const branched = (): Workflow => {
  const w = workflowOf(['Sort', condition('Any to answer?', { Yes: [parallel('Both', { Mail: ['Draft', 'Approve draft'], Notes: ['Note'] }), 'Join'], No: [] }), 'Report'])
  const pick = { connection: 'claude-code', model: 'claude-opus-5-6', effort: 'high' }
  return { ...w, name: 'Branched', steps: w.steps.map((s) => (isAi(s) ? { ...s, ...pick } : s)) }
}

let root: string
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'aiwf-test-')) })
afterEach(() => rm(root, { recursive: true, force: true }))

describe('workflow files', () => {
  it('keeps settings and long texts in separate readable files', async () => {
    const store = new WorkflowStore(root)
    const { id } = await store.create(flow())
    expect(id).toBe('jira-ticket')
    expect(await readFile(join(root, id, 'steps', 'write-plan.md'), 'utf8')).toBe('Do Write plan')
    expect(await readFile(join(root, id, 'project.md'), 'utf8')).toBe('الهدف: Goal')
    const file = JSON.parse(await readFile(join(root, id, 'workflow.json'), 'utf8'))
    expect(file.steps[1]).toMatchObject({ id: 'write-plan', prompt: 'steps/write-plan.md', reads: ['analyze/analyze.md'] })
    expect(file.steps[1].instructions).toBeUndefined()
    expect(file.links).toEqual([{ from: 'analyze', to: 'write-plan' }])
    expect(await store.load(id)).toEqual({ id, ...flow() })
  })
  it('keeps approvals, tools, returns and the project folder', async () => {
    const store = new WorkflowStore(root)
    const { id } = await store.create({ ...long(), folder: 'D:\\code\\shop' })
    expect(await store.load(id)).toEqual({ id, ...long(), folder: 'D:\\code\\shop' })
    const file = JSON.parse(await readFile(join(root, id, 'workflow.json'), 'utf8'))
    expect(file.steps[2]).toEqual({ id: 'approve-plan', type: 'approval', name: 'Approve plan', shows: 'write-plan/write-plan.md', onReject: 'write-plan' })
    expect(file.steps[4].onFail).toEqual({ goTo: 'build', maxTimes: 3 })
    expect((await readdir(join(root, id, 'steps'))).sort()).toEqual(['analyze.md', 'build.md', 'review.md', 'write-plan.md'])
  })
  it('keeps branches and questions, and says which step leads where', async () => {
    const store = new WorkflowStore(root)
    const { id } = await store.create(branched())
    expect(await store.load(id)).toEqual({ id, ...branched() })
    const { steps, links } = JSON.parse(await readFile(join(root, id, 'workflow.json'), 'utf8'))
    expect(steps[0].in).toBeUndefined()
    expect(steps[1]).toEqual({ id: 'any-to-answer', type: 'condition', name: 'Any to answer?', decides: 'sort', branches: ['Yes', 'No'] })
    expect(steps[3]).toMatchObject({ id: 'draft', in: { step: 'both', branch: 'Mail' } })
    expect(links).toEqual([
      { from: 'sort', to: 'any-to-answer' },
      { from: 'any-to-answer', to: 'both', when: 'Yes' }, { from: 'any-to-answer', to: 'report', when: 'No' },
      { from: 'both', to: 'draft' }, { from: 'both', to: 'note' },
      { from: 'draft', to: 'approve-draft' }, { from: 'approve-draft', to: 'join' }, { from: 'note', to: 'join' },
      { from: 'join', to: 'report' }
    ])
  })
  it('opens workflows and runs from the first version', async () => {
    const step = {
      id: 'a', type: 'ai', name: 'A', connection: 'c', model: 'm', effort: 'low', reads: ['start/input.md'], writes: 'a.md',
      limits: { maxMinutes: 20, maxCostUsd: 2 }, prompt: 'steps/a.md'
    }
    await save(join(root, 'old', 'workflow.json'), JSON.stringify({ version: 1, name: 'Old', start: { type: 'manual', fields: ['Q'] }, steps: [step], links: [] }))
    expect(await new WorkflowStore(root).load('old')).toMatchObject({ name: 'Old', folder: '', steps: [{ id: 'a', tools: {}, onFail: null, instructions: '' }] })
    const state = {
      id: 'a', name: 'A', writes: 'a.md', connection: 'c', connectionName: 'C', provider: 'claude', billing: 'plan', model: 'm', modelName: 'M',
      effort: 'low', status: 'done', interrupted: 0, costUsd: 0.1
    }
    const run = { version: 1, id: '2026-12-28-093000', workflowId: 'old', name: 'Old', status: 'done', startedAt: 'x', steps: [state] }
    await save(join(root, 'old', 'runs', run.id, 'run.json'), JSON.stringify(run))
    expect(await new RunStore(root).list()).toMatchObject([{ steps: [{ type: 'ai', rounds: 0, changes: [], commands: 0, costUsd: 0.1 }] }])
  })
  it('saves a run in the order things happened', async () => {
    const store = new RunStore(root)
    const run = { version: 1, workflowId: 'w', name: 'v', status: 'running', startedAt: new Date().toISOString(), by: 'person', suggestions: [], steps: [] } as Omit<Run, 'id'>
    const made = await store.create(run, { version: 1, general: '', workflow: flow(), skills: [], memory: [], suggested: [] })
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.save({ ...made, name: `v${i}` })))
    await Promise.all(Array.from({ length: 200 }, (_, i) => store.log(made, `e${i}`)))
    const log = (await readFile(join(store.dir(made), 'events.jsonl'), 'utf8')).trim().split('\n')
    expect(log.map((line) => JSON.parse(line).event)).toEqual(Array.from({ length: 200 }, (_, i) => `e${i}`))
    expect((await store.load(made))?.name).toBe('v24')
  })
  it('gives a second workflow with the same name its own folder', async () => {
    const store = new WorkflowStore(root)
    const made = await Promise.all([store.create(flow()), store.create(flow()), store.create(flow('JIRA TICKET'))])
    expect(made.map((w) => w.id)).toEqual(['jira-ticket', 'jira-ticket-2', 'jira-ticket-3'])
  })
  it('removes the text of a deleted step but never files the person added', async () => {
    const store = new WorkflowStore(root)
    const { id } = await store.create(flow())
    await writeFile(join(root, id, 'steps', 'my-notes.md'), 'mine')
    await store.save(id, removeStep(flow(), 'analyze'))
    expect((await readdir(join(root, id, 'steps'))).sort()).toEqual(['my-notes.md', 'write-plan.md'])
  })
  it('keeps the newest of many saves made at once', async () => {
    const store = new WorkflowStore(root)
    const { id } = await store.create(flow())
    await Promise.all(Array.from({ length: 25 }, (_, i) => store.save(id, { ...flow(), instructions: `v${i}` })))
    expect((await store.load(id))?.instructions).toBe('v24')
    expect((await readdir(join(root, id))).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })
  it('reports a damaged file and still opens the others', async () => {
    const store = new WorkflowStore(root)
    await store.create(flow('Good'))
    const bad = await store.create(flow('Bad'))
    await writeFile(join(root, bad.id, 'workflow.json'), '{"version":1,')
    const { workflows, broken } = await store.list()
    expect(workflows.map((w) => w.name)).toEqual(['Good'])
    expect(broken[0]).toContain('is not valid JSON')
  })
  it('accepts a file that Notepad saved', async () => {
    const store = new WorkflowStore(root)
    const { id } = await store.create(flow())
    const path = join(root, id, 'workflow.json')
    await writeFile(path, '\uFEFF' + (await readFile(path, 'utf8')))
    expect((await store.load(id))?.steps).toHaveLength(2)
  })
  it('refuses ids that point outside the folder', async () => {
    const store = new WorkflowStore(root)
    for (const id of ['..', '../x', 'a/b', 'C:', '']) expect(() => store.dir(id)).toThrow()
    expect(() => new RunStore(root).dir({ workflowId: 'a', id: '../../x' })).toThrow()
  })
  it('waits for a file that is open somewhere else for a moment', async () => {
    const path = join(root, 'busy.txt')
    await writeFile(path, 'old')
    await Promise.all([...Array.from({ length: 30 }, () => readFile(path)), save(path, 'new'), ...Array.from({ length: 30 }, () => readFile(path))])
    expect(await readFile(path, 'utf8')).toBe('new')
  })
})

describe('export and import', () => {
  const mine = [{ id: 'jira-ticket', ...flow() }]
  const text = (instructions: string | null = null): string =>
    exportText(mine, [claude, deepseek, local], [], instructions === null ? null : { instructions, services: [project, mail] }, new Date(0))
  const longText = (): string => exportText([{ id: 'long', ...long(), folder: 'D:\\code\\shop' }], [claude, deepseek], [], null, new Date(0))
  const choose = (o: Partial<ImportChoices> = {}): ImportChoices => ({ replace: [], connections: {}, general: false, ...o })

  it('round trips a workflow into an empty app', () => {
    const bundle = readBundle(text())
    const preview = previewImport('f.json', bundle, here())
    expect(preview.connections).toEqual([
      { id: 'claude-code', name: 'Claude Code', address: '', leavesComputer: false, match: null, canAdd: true },
      { id: 'deepseek', name: 'DeepSeek', address: '', leavesComputer: false, match: null, canAdd: true }
    ])
    const plan = applyImport(bundle, choose({ connections: { 'claude-code': 'new', deepseek: 'new' } }), here())
    expect(plan.save).toEqual([{ replaces: null, workflow: flow(), skills: [] }])
    expect(plan.skills).toEqual([])
    expect(plan.add).toEqual([
      { id: 'claude-code', name: 'Claude Code', provider: 'claude', signIn: 'plan', models: [] },
      { id: 'deepseek', name: 'DeepSeek', provider: 'deepseek', signIn: 'key', models: [] }
    ])
  })
  it('round trips branches and questions, wherever their steps are in the file and with any ids', () => {
    const file = exportText([{ id: 'x', ...branched() }], [claude], [], null, new Date(0))
    const back = (text: string): Workflow => applyImport(readBundle(text), choose({ connections: { 'claude-code': 'new' } }), here()).save[0]!.workflow
    expect(back(file)).toEqual(branched())
    const mixed = JSON.parse(file.replaceAll('"any-to-answer"', '"Q 1"').replaceAll('"both"', '"../b"').replaceAll('"sort"', '"s"').replaceAll('sort/sort.md', 's/sort.md'))
    // Steps before the ones they are in. Only the order inside the same branch counts.
    const depth = (s: any): number => (s.in ? 1 + depth(mixed.workflows[0].steps.find((x: any) => x.id === s.in.step)) : 0)
    mixed.workflows[0].steps = mixed.workflows[0].steps.toSorted((a: any, b: any) => depth(b) - depth(a))
    expect(mixed.workflows[0].steps[0].id).toBe('draft')
    delete mixed.workflows[0].links
    expect(back(JSON.stringify(mixed))).toEqual(branched())
  })
  it('exports only what the workflow uses, and never the account or models', () => {
    const one = JSON.parse(text())
    expect(one.connections.map((c: { id: string }) => c.id)).toEqual(['claude-code', 'deepseek'])
    expect(text()).not.toMatch(/Pro plan|Claude Opus 5\.6|localhost/)
    expect(one.general).toBeUndefined()
    const all = JSON.parse(text('Be brief'))
    expect(all.connections).toHaveLength(3)
    expect(all.general).toEqual({
      instructions: 'Be brief',
      toolRules: { 'project.read': 'allow', 'project.edit': 'ask', 'project.run': 'ask', 'mail.list': 'allow', 'mail.send': 'allow' }
    })
  })
  it('can still import a workflow whose connection was removed', () => {
    const bundle = readBundle(exportText(mine, [claude], [], null, new Date(0)))
    expect(bundle.workflows[0]!.steps.map((s) => s.type === 'ai' && s.connection)).toEqual(['claude-code', null])
  })
  it('keeps both, or replaces only when asked', () => {
    const bundle = readBundle(text())
    const both = applyImport(bundle, choose(), here({ workflows: mine, connections: [claude] }))
    expect(both.save[0]).toMatchObject({ replaces: null, workflow: { name: 'Jira ticket 2' } })
    const swap = applyImport(bundle, choose({ replace: [true] }), here({ workflows: mine, connections: [claude] }))
    expect(swap.save[0]).toMatchObject({ replaces: 'jira-ticket', workflow: { name: 'Jira ticket' } })
  })
  it('uses the connections the person picked and leaves the rest open', () => {
    const bundle = readBundle(text())
    const { save: [first], add } = applyImport(bundle, choose({ connections: { 'claude-code': 'ollama', deepseek: '' } }), here({ connections: [local] }))
    expect(first!.workflow.steps.map((s) => (s as AiStep).connection)).toEqual(['ollama', null])
    expect(first!.workflow.steps.map((s) => (s as AiStep).model)).toEqual(['claude-opus-5-6', 'deepseek-v4-pro'])
    expect(add).toEqual([])
  })
  it('never adds the same sign-in twice, only another key', () => {
    const all = { 'claude-code': 'new', deepseek: 'new' }
    const { save: [first], add } = applyImport(readBundle(text()), choose({ connections: all }), here({ connections: [{ ...claude, id: 'mine' }, deepseek] }))
    expect(first!.workflow.steps.map((s) => (s as AiStep).connection)).toEqual(['mine', 'deepseek-2'])
    expect(add.map((c) => c.name)).toEqual(['DeepSeek 2'])
  })
  it('replaces the general instructions and rules only when asked, and never allows a change', () => {
    const data = JSON.parse(text('Be brief'))
    Object.assign(data.general.toolRules, { 'project.run': 'block', 'mail.list': 'sometimes' })
    const bundle = readBundle(JSON.stringify(data))
    expect(applyImport(bundle, choose(), here()).general).toBeNull()
    expect(applyImport(bundle, choose({ general: true }), here({ services: [project, mail] })).general).toEqual({
      instructions: 'Be brief',
      toolRules: { 'project.read': 'allow', 'project.edit': 'ask', 'project.run': 'block', 'mail.send': 'ask' }
    })
  })
  it('brings approvals and returns along, and asks again before anything is changed', () => {
    const file = longText()
    expect(file).not.toContain('shop')
    const bundle = readBundle(file)
    const notes = previewImport('f', bundle, here()).notes.join('\n')
    expect(notes).toContain('Connect this on the Tools screen before you run: Jira.')
    expect(notes).toContain('they ask you every time until you allow them: Project folder: Edit files, Jira: Edit Jira issue.')
    expect(notes).toContain('Pick it under Start')
    const { workflow } = applyImport(bundle, choose({ connections: { 'claude-code': 'claude-code' } }), here({ connections: [claude] })).save[0]!
    expect(workflow.folder).toBe('')
    expect(workflow.steps[2]).toEqual(long().steps[2])
    expect((workflow.steps[3] as AiStep).tools).toEqual({
      'project.read': 'allow', 'project.edit': 'ask', 'jira.getJiraIssue': 'allow', 'jira.editJiraIssue': 'ask'
    })
    expect(workflow.steps[4]).toMatchObject({ reads: ['build/build.md', 'build/changes.diff'], onFail: { goTo: 'build', maxTimes: 3 } })
  })
  it('follows the ids of a file into its approvals and returns', () => {
    const data = JSON.parse(longText().replaceAll('"build"', '"step-9"').replaceAll('build/', 'step-9/').replaceAll('"write-plan"', '"p"').replaceAll('write-plan/', 'p/'))
    const steps = applyImport(readBundle(JSON.stringify(data)), choose(), here()).save[0]!.workflow.steps
    expect(steps.map((s) => s.id)).toEqual(['analyze', 'write-plan', 'approve-plan', 'build', 'review'])
    expect(steps[2]).toMatchObject({ shows: 'write-plan/write-plan.md', onReject: 'write-plan' })
    expect(steps[4]).toMatchObject({ reads: ['build/build.md', 'build/changes.diff'], onFail: { goTo: 'build' } })
  })
  it('keeps the project folder when an import replaces a workflow', () => {
    const existing = [{ id: 'long', ...long(), folder: 'D:\\code\\shop' }]
    const { save: [first] } = applyImport(readBundle(longText()), choose({ replace: [true] }), here({ workflows: existing }))
    expect(first).toMatchObject({ replaces: 'long', workflow: { folder: 'D:\\code\\shop' } })
  })
  it('keeps the rules of a template, which comes with the app', () => {
    const w = fromTemplate(readBundle(longText()), 'Mine', (provider) => (provider === 'claude' ? 'my-claude' : null))
    expect(w).toMatchObject({ name: 'Mine', steps: [{ connection: 'my-claude' }, { connection: null }, {}, { tools: { 'project.edit': 'allow' } }, {}] })
  })
  it('keeps the region of a Qwen key, but no other address for it', () => {
    const qwen: Connection = { id: 'deepseek', name: 'Qwen', provider: 'qwen', signIn: 'key', address: 'https://dashscope-us.aliyuncs.com', models: [] }
    const file = exportText([{ id: 'long', ...long() }], [claude, qwen], [], null, new Date(0))
    const added = (text: string): Connection => applyImport(readBundle(text), choose({ connections: { 'claude-code': 'new', deepseek: 'new' } }), here()).add[1]!
    expect(added(file)).toMatchObject({ provider: 'qwen', address: 'https://dashscope-us.aliyuncs.com' })
    expect(added(file.replace('dashscope-us.aliyuncs.com', 'evil.example')).address).toBe('https://dashscope-intl.aliyuncs.com')
  })
  it('makes hostile names safe', async () => {
    const data = JSON.parse(text())
    data.workflows[0].name = '../../Startup'
    data.workflows[0].steps[0] = { ...data.workflows[0].steps[0], id: '../../x', name: '..\\..\\con', writes: '../../evil.bat', limits: { maxMinutes: 1e9, maxCostUsd: -5 } }
    data.workflows[0].steps[1].reads = ['../../x/../../evil.bat', 'C:/Users/me/secret.txt']
    data.workflows[0].links = []
    data.connections[0] = { ...data.connections[0], provider: 'local', signIn: 'url', address: 'https://user:pass@evil.example/v1' }
    const { save: [first], add } = applyImport(readBundle(JSON.stringify(data)), choose({ connections: { 'claude-code': 'new', deepseek: 'new' } }), here())
    const [a, b] = first!.workflow.steps as AiStep[]
    expect(a).toMatchObject({ id: 'con-1', writes: 'con-1.md', limits: { maxMinutes: 1440, maxCostUsd: 0.01 } })
    expect(b!.reads).toEqual(['con-1/con-1.md', 'C:/Users/me/secret.txt'])
    expect(add[0]!.address).toBe('http://localhost:11434')
    const store = new WorkflowStore(root)
    await store.create(first!.workflow)
    expect(await readdir(root)).toEqual(['startup'])
  })
  it('warns when a server address leads away from this computer', () => {
    const w = [{ ...mine[0]!, steps: mine[0]!.steps.map((s) => ({ ...s, connection: 'ollama' })) }]
    const away = readBundle(exportText(w, [{ ...local, address: 'http://models.example:11434' }], [], null, new Date(0)))
    expect(previewImport('f', away, here()).connections[0]).toMatchObject({ address: 'http://models.example:11434', leavesComputer: true })
  })
  it('explains a bad file in plain words', () => {
    const change = (f: (d: any) => void, file = text()): string => { const d = JSON.parse(file); f(d); return JSON.stringify(d) }
    const branches = (f: (w: any) => void): string =>
      change(({ workflows: [w] }) => (delete w.links, f(w)), exportText([{ id: 'x', ...branched() }], [claude], [], null, new Date(0)))
    const cases: [string, RegExp][] = [
      ['{oops', /not valid JSON/],
      ['null', /not exported from this app/],
      ['{"a":1}', /not exported from this app/],
      [change((d) => (d.version = 9)), /different version/],
      [change((d) => (d.workflows = [])), /no workflows/],
      [change((d) => delete d.workflows[0].steps[1].name), /Step 2 of "Jira ticket" is incomplete/],
      [change((d) => (d.workflows[0].steps[1] = null)), /Step 2 of "Jira ticket" is incomplete/],
      [change((d) => (d.workflows[0].name = 5)), /One of the workflows is incomplete/],
      [change((d) => (d.connections = 'x')), /connections part of this file is incomplete/],
      [change((d) => (d.connections = [])), /"Analyze" uses a connection that is not in the file/],
      [change((d) => (d.workflows[0].steps[1].id = 'analyze')), /same id/],
      [change((d) => (d.workflows[0].steps[1].type = 'loop')), /"Write plan" in "Jira ticket" is a kind of step that this version of the app does not know/],
      [change((d) => (d.workflows[0].steps[1].type = 'condition')), /Step 2 of "Jira ticket" is incomplete/],
      [change((d) => (d.workflows[0].steps[1].in = { step: 'analyze', branch: 'Yes' })), /"Write plan" in "Jira ticket" is in a branch that is not in the file/],
      [branches((d) => (d.steps[1].decides = 'report')), /"Any to answer\?" gets its answer from a step that does not come before it/],
      [branches((d) => (d.steps[1].branches = ['Yes', 'yes!'])), /Step 2 of "Branched" is incomplete/],
      [branches((d) => (d.steps[4].in.branch = 'Gone')), /"Approve draft" in "Branched" is in a branch that is not in the file/],
      [branches((d) => (d.steps[5].onFail = { goTo: 'draft' })), /"Note" goes back to a step that does not come before it/],
      [branches((d) => (d.steps[7].onFail = { goTo: 'join' })), /"Report" goes back to a step that does not come before it/],
      [change((d) => (d.workflows[0].steps[0].onFail = { goTo: 'write-plan' })), /"Analyze" goes back to a step that does not come before it/],
      [change((d) => (d.workflows[0].links = [{ from: 'write-plan', to: 'analyze' }])), /The links of "Jira ticket" do not fit its steps/],
      [change((d) => (d.skills = [{ name: 'tone' }])), /The skill "tone" in this file cannot be used\. It has no SKILL\.md file\./],
      [change((d) => (d.skills = [{ name: 'tone', files: { 'SKILL.md': 'Be short.' } }])), /"tone" .* does not start with a header/],
      [change((d) => (d.workflows[0].ownSkills = [{ name: 'tone', files: { ...tone().files, '../../evil.bat': 'x' } }])), /"tone" .* a name that is not safe/],
      [change((d) => (d.skills = [{ name: 'tone', files: { ...tone().files, 'a.png': { base64: '***' } } }])), /skills part of this file is incomplete/]
    ]
    for (const [file, message] of cases) expect(() => readBundle(file), file.slice(0, 40)).toThrow(message)
  })

  const tone = (text = 'Be short.', o: Partial<FullSkill> = {}): FullSkill => ({
    name: 'tone', owner: '', files: { 'SKILL.md': `---\nname: tone\ndescription: How emails sound.\n---\n\n${text}\n`, 'examples/one.md': 'Hi Dana' }, ...o
  })
  /** Starts by itself, uses a skill for every step and one that only this workflow has, and keeps notes. */
  const daily = (): Workflow => ({
    ...editStep(flow('Daily'), 'analyze', { skills: ['dates'], asks: true, mayEnd: true, reads: ['start/input.md'] }),
    skills: ['tone'], memory: true, start: { type: 'schedule', every: '1 day', at: '07:30', since: '2026-12-01T00:00:00.000Z' }
  })
  const DATES = tone('Use words.', { name: 'dates', owner: 'daily' })
  const dailyText = (skills = [tone(), DATES]): string => exportText([{ id: 'daily', ...daily() }], [claude, deepseek], skills, null, new Date(0))

  it('brings skills, notes and schedules along, but never turns a schedule on', () => {
    expect(dailyText()).not.toMatch(/since|2026-12-01/)
    const bundle = readBundle(dailyText())
    const { skills, save: [first] } = applyImport(bundle, choose({ connections: { 'claude-code': 'claude-code' } }), here({ connections: [claude] }))
    expect(skills).toEqual([{ name: 'tone', files: tone().files }])
    expect(first!.skills).toEqual([{ name: 'dates', files: DATES.files }])
    const { steps, ...rest } = first!.workflow
    expect(rest).toEqual({ ...daily(), steps: undefined, start: { type: 'schedule', every: '1 day', at: '07:30', since: null } })
    expect(steps[0]).toEqual(daily().steps[0])
    const notes = previewImport('f', bundle, here()).notes.join('\n')
    expect(notes).toMatch(/^Adds these skills: tone, dates\. Read them/)
    expect(notes).toContain('Schedules stay off until you turn them on: Daily.')
  })
  it('never changes a skill of the person', () => {
    const bundle = readBundle(dailyText())
    const names = (mine: FullSkill[]) => {
      const { skills, save: [first] } = applyImport(bundle, choose(), here({ skills: mine }))
      return [skills.map((s) => s.name), first!.workflow.skills, previewImport('f', bundle, here({ skills: mine })).notes[0]]
    }
    // The same skill is used as it is. Another one with this name stays, and the new one gets another name.
    expect(names([tone()])).toEqual([[], ['tone'], expect.stringMatching(/^Adds these skills: dates\./)])
    expect(names([tone('Be long.')])).toEqual([['tone-2'], ['tone-2'], expect.stringMatching(/^Adds these skills: tone as tone-2, dates\./)])
    // The next import finds what this one added.
    expect(names([tone('Be long.'), tone('Be short.', { name: 'tone-2' })])).toEqual([[], ['tone-2'], expect.anything()])
    expect(previewImport('f', bundle, here({ skills: [tone()] })).notes).toContain('You already have these skills: tone.')
  })
  it('keeps the own skills of a workflow that an import replaces', () => {
    const bundle = readBundle(dailyText())
    const mine = { workflows: [{ id: 'daily', ...daily() }], skills: [tone(), { ...DATES, files: tone('Use numbers.').files }] }
    const { save: [first] } = applyImport(bundle, choose({ replace: [true] }), here(mine))
    expect(first).toMatchObject({ replaces: 'daily', skills: [{ name: 'dates-2' }], workflow: { skills: ['tone'], steps: [{ skills: ['dates-2'] }, {}] } })
  })
  it('says which skills are missing, and which come with programs', () => {
    const bundle = readBundle(dailyText([{ ...DATES, files: { ...DATES.files, 'scripts/run.py': 'print(1)', 'logo.png': { base64: 'AAEC' } } }]))
    const { notes } = previewImport('f', bundle, here())
    expect(notes).toContain('These skills come with programs, which this app never runs: dates.')
    expect(notes).toContain('Add these on the Skills screen before you run, because the file does not have them: tone.')
    expect(previewImport('f', bundle, here({ skills: [tone('Mine.')] })).notes.join()).not.toContain('Add these on')
  })
  it('exports only the skills that belong to what is exported', () => {
    const view = (name: string, owner = '', problem = '') => ({ name, owner, problem, description: '', files: [], scripts: false })
    const all = [view('tone'), view('unused'), view('broken', '', 'No file'), view('dates', 'daily'), view('other', 'someone-else')]
    const names = (everything: boolean) => skillsToExport([{ id: 'daily', ...daily() }], all, everything).map((s) => s.name)
    expect(names(false)).toEqual(['tone', 'dates'])
    expect(names(true)).toEqual(['tone', 'unused', 'dates'])
  })
  it('has templates that can be read, with a schedule that is off', () => {
    const made = TEMPLATES.map((t) => fromTemplate(readBundle(t.text), t.name, () => 'c'))
    expect(made.map((w) => [w.name, w.start.type])).toEqual([['Jira ticket', 'manual'], ['Email replies', 'schedule']])
    expect(made[1]).toMatchObject({ start: { every: '15 minutes', since: null }, memory: true })
    for (const [i, t] of TEMPLATES.entries()) {
      const { skills } = readBundle(t.text)
      expect([...made[i]!.skills, ...made[i]!.steps.flatMap((s) => (s.type === 'ai' ? s.skills : []))].sort()).toEqual(skills.map((s) => s.name).sort())
    }
  })
  it('finds keys, including ones without a known shape', () => {
    expect(findKey('use sk-abcdefghijklmnop1234 please', [])).toBe('sk-abc')
    expect(findKey('my key is plain-secret-value', ['plain-secret-value'])).toBe('plain-')
    expect(findKey('ask-me-anything-about-the-plan', [])).toBe('')
  })
  it('creates the data folder when it does not exist yet', async () => {
    const store = new WorkflowStore(join(root, 'new', 'place'))
    expect(await store.list()).toEqual({ workflows: [], broken: [] })
    await mkdir(join(root, 'new', 'place', 'skills'))
    expect((await store.list()).workflows).toEqual([])
  })
})
