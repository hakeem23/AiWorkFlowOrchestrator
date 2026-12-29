import { readFile, stat, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import { adapterFor } from '../adapters/index'
import { answersText, buildPrompt } from '../engine/prompt'
import { Runner, StepError, type Who } from '../engine/runner'
import { skillsOf } from '../engine/skills'
import { onlyReads } from '../gateway/presets'
import { lookAt, openProject, removeCopy } from '../gateway/project'
import { Services } from '../gateway/services'
import { openWorkbench } from '../gateway/workbench'
import { CANCELLED, type Api, type Events, type ModelPick, type RunRef, type SkillRef } from '../shared/api'
import { PROVIDERS, cleanAddress, qwenRegion, signsInOnPage, type Connection, type ConnectionView } from '../shared/connection'
import { givenNotes, sameNote } from '../shared/memory'
import { isHeld, runKey, stuckSteps, type Live, type Run, type Snapshot, type StepState } from '../shared/run'
import { timesText } from '../shared/schedule'
import { sameName, skillsFor, type SkillView } from '../shared/skill'
import { splitRef, toolRef } from '../shared/tool'
import {
  CHANGES,
  START_FILE,
  changesProject,
  filesBefore,
  isAi,
  output,
  pickProblem,
  questions,
  slug,
  stepProblem,
  unique,
  usesSkill,
  workflowProblem,
  type Setup,
  type StoredWorkflow,
  type Workflow
} from '../shared/workflow'
import { applyImport, exportText, findKey, fromTemplate, previewImport, readBundle, skillsToExport, type Bundle, type FullSkill, type Local } from '../store/bundle'
import { MemoryStore } from '../store/memory'
import { RunStore } from '../store/runs'
import { SettingsStore, type Secrets } from '../store/settings'
import { SkillStore } from '../store/skills'
import { TEMPLATES } from '../store/templates'
import { WorkflowStore } from '../store/workflows'
import { Scheduler } from './schedule'

export interface Question {
  title: string
  detail: string
  yes: string
}

/** Something the person should know about although the app may be out of sight. Never has anything from a file or a message in it. */
export interface News {
  title: string
  text: string
  /** True when nothing goes on without the person. */
  urgent: boolean
  run?: RunRef
}

/** What the desktop does for the app. Tests bring their own. */
export interface Desktop {
  /** Holds the connections. */
  configDir: string
  /** Holds the workflows and their runs. */
  dataDir: string
  secrets: Secrets
  confirm(question: Question): Promise<boolean>
  pickSave(name: string): Promise<string | null>
  pickOpen(): Promise<string | null>
  pickFolder(title: string): Promise<string | null>
  /** Whether the app starts with the computer. null when it cannot, because it is not installed. */
  startup: { get(): boolean | null; set(on: boolean): void }
  trash(path: string): Promise<void>
  open(path: string): Promise<void>
  /** Opens a page in the person's browser. */
  browse(url: string): Promise<void>
  send<K extends keyof Events>(event: K, data: Events[K]): void
  tell(news: News): void
}

export interface App {
  api: Api
  /** Goes on with the runs that were going when the app closed, and starts to follow the schedules. */
  resume(): Promise<void>
  schedules: Scheduler
  isRunning(): boolean
  close(): Promise<void>
}

/** For work that may wait for the person's browser. Starting something else, or `cancel`, stops what was waiting. */
function oneAtATime() {
  let now = new AbortController()
  return {
    cancel: () => now.abort(),
    async run<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
      now.abort()
      const mine = (now = new AbortController())
      try {
        return await work(mine.signal)
      } catch (error) {
        throw mine.signal.aborted ? new Error(CANCELLED) : error
      }
    }
  }
}

export function createApp(desktop: Desktop, connect = adapterFor): App {
  const { secrets, dataDir } = desktop
  const workflowsDir = join(dataDir, 'workflows')
  const workflows = new WorkflowStore(workflowsDir)
  const runs = new RunStore(workflowsDir)
  const memory = new MemoryStore(workflowsDir)
  const library = new SkillStore(dataDir)
  const settings = new SettingsStore(desktop.configDir, dataDir)
  const services = new Services(desktop.configDir, secrets, (url) => desktop.browse(url))
  const codeDir = join(dataDir, 'code')
  /** Where Codex keeps the sign-in to ChatGPT, and Grok Build the one to Grok. */
  const signInDir = ({ provider }: Connection): string => join(desktop.configDir, provider === 'grok' ? 'grok' : 'codex')
  /** The runs that were running at the last change. */
  const going = new Set<string>()
  const runner = new Runner({
    runs,
    prepare: (work) => openWorkbench(work.step, services, work.hooks, () => openProject(codeDir, work)),
    changed(run) {
      desktop.send('run', run)
      if (run.status === 'running') {
        going.add(runKey(run))
        held(run)
      } else if (going.delete(runKey(run))) void ended(run)
      else void schedules.refresh()
    },
    live(live) {
      desktop.send('live', live)
      asked(live)
    },
    async adapter(step) {
      const connection = (await settings.connections()).find((c) => c.id === step.connection)
      if (!connection) throw new StepError(`The connection ${step.connectionName} was removed. Pick another model.`)
      const key = await keyOf(connection)
      if (connection.signIn === 'key' && !key) throw new StepError(`Sign in to ${connection.name} on the Models screen first.`)
      return connect(connection, key, signInDir(connection))
    }
  })
  const schedules = new Scheduler({
    workflows: async () => (await workflows.list()).workflows,
    runs: (id) => runs.list(id),
    problem: async (workflow) => problemOf(workflow, await setup(workflow.id)),
    start: (id) => startRun(id, [], 'schedule'),
    changed: (all) => desktop.send('schedules', all),
    failed: ({ name }, problem) => desktop.tell({ title: `${name} could not start`, text: problem, urgent: true })
  })
  const starting = new Set<string>()
  let importing: Bundle | null = null
  const connecting = oneAtATime()
  const signingIn = oneAtATime()
  const reach = (work: (signal: AbortSignal) => Promise<void>) => connecting.run(work).then(() => services.list())

  /** What one workflow can use. */
  const setup = async (workflowId: string): Promise<Setup> => ({
    connections: await views(),
    services: await services.list(),
    skills: skillsFor(await library.list(), workflowId)
  })
  /** Everything here that an import has to be compared with. */
  async function local(connections: Connection[]): Promise<Local> {
    const known = await services.list()
    const usable = (await library.list()).filter((s) => !s.problem)
    return {
      workflows: (await workflows.list()).workflows,
      connections,
      services: known,
      skills: await withFiles(usable),
      reads: (ref) => onlyReads(known, ref)
    }
  }
  const withFiles = (skills: SkillView[]): Promise<FullSkill[]> =>
    Promise.all(skills.map(async ({ name, owner }) => ({ name, owner, files: await library.files({ name, owner }) })))

  // Connections

  const keyOf = async (c: Connection): Promise<string> => (c.signIn === 'key' ? secrets.get(c.id) : '')

  async function views(): Promise<ConnectionView[]> {
    return Promise.all(
      (await settings.connections()).map(async (c) => ({
        ...c,
        ready: c.models.length > 0 && (c.signIn !== 'key' || (await keyOf(c)) !== '')
      }))
    )
  }

  // Two tests can finish at the same time. Changes run one by one, so that neither overwrites the other.
  let last: Promise<unknown> = Promise.resolve()
  function change(edit: (list: Connection[]) => Connection[] | Promise<Connection[]>): Promise<ConnectionView[]> {
    const next = last.then(async () => {
      await settings.saveConnections(await edit(await settings.connections()))
      return views()
    })
    last = next.catch(() => {})
    return next
  }

  /** Tests the sign-in and returns the connection with its models. With `again`, the person signs in anew, if there is a page for that. */
  async function checked(connection: Connection, key: string, again: boolean): Promise<Connection> {
    if (connection.signIn === 'key') {
      if (!key) throw new Error('Enter the API key.')
      if (!/^[\x21-\x7e]{8,}$/.test(key)) throw new Error('This does not look like an API key.')
    }
    const adapter = connect(connection, key, signInDir(connection))
    const found =
      again && signsInOnPage(connection)
        ? await signingIn.run((signal) => adapter.check({ open: (url) => desktop.browse(url), signal }))
        : await adapter.check()
    if (!found.models.length) {
      throw new Error(
        connection.provider === 'local'
          ? `${connection.name} works, but has no models yet. Add one with "ollama pull", then try again.`
          : `${connection.name} works, but offers no models for this sign-in.`
      )
    }
    return { ...connection, ...found }
  }

  // Runs

  function whoOf(pick: ModelPick, connections: ConnectionView[]): Who {
    const problem = pickProblem(pick, connections)
    if (problem) throw new Error(problem.text)
    const connection = connections.find((c) => c.id === pick.connection)!
    const model = connection.models.find((m) => m.id === pick.model)!
    return {
      connection: connection.id,
      connectionName: connection.name,
      provider: connection.provider,
      billing: connection.billing ?? 'usage',
      model: model.id,
      modelName: model.name,
      effort: model.efforts.length ? pick.effort : null,
      tools: model.tools !== false
    }
  }

  /** What the steps of a run get besides their own instructions. */
  async function given(workflowId: string, workflow: Workflow, skills: SkillView[]): Promise<Pick<Snapshot, 'general' | 'skills' | 'memory' | 'suggested'>> {
    const used = [workflow, ...workflow.steps.filter(isAi)].flatMap((x) => x.skills)
    const notes = givenNotes(await memory.list(workflowId)).map((n) => n.text)
    const earlier = workflow.memory ? (await runs.list(workflowId)).flatMap((r) => r.suggestions.map((s) => s.text)) : []
    return {
      general: await settings.general(),
      skills: await Promise.all(skills.filter((s) => used.includes(s.name) && !s.problem).map((s) => library.copy(s))),
      memory: notes,
      suggested: [...new Set(earlier)].filter((text) => !notes.some((note) => sameNote(note, text))).slice(0, 30)
    }
  }

  /** The first file of a run: what the person typed, or since when a workflow with a schedule has to look for something new. */
  async function inputOf(workflowId: string, workflow: Workflow, answers: string[], by: Run['by']): Promise<string> {
    if (workflow.start.type === 'manual') return answersText(questions(workflow).map((label, i) => ({ label, value: String(answers[i] ?? '') })))
    const last = (await runs.list(workflowId)).find((r) => r.status === 'done')
    return timesText(new Date(), last ? new Date(last.startedAt) : null, by === 'schedule')
  }

  /** Why a workflow cannot run, or ''. */
  function problemOf(workflow: Workflow, have: Setup): string {
    if (!workflow.steps.length) return 'Add a step before you run.'
    const problem = workflowProblem(workflow, have)
    if (problem) return problem.text
    const problems = workflow.steps.map((step) => ({ step, problem: stepProblem(workflow, step, have) }))
    const first = problems.find((p) => p.problem)
    return first ? `${first.step.name}: ${first.problem!.text}` : ''
  }

  async function begin(workflowId: string, answers: string[], by: Run['by']) {
    const stored = await workflows.load(workflowId)
    if (!stored) throw new Error('This workflow is not in its folder any more.')
    const { id: _, ...workflow } = stored
    const have = await setup(workflowId)
    const problem = problemOf(workflow, have)
    if (problem) throw new Error(problem)
    const steps = workflow.steps.map((step): StepState => {
      const common = { id: step.id, name: step.name, in: step.in, status: 'pending' as const, interrupted: 0, rounds: 0 }
      if (step.type === 'approval') return { ...common, type: step.type, shows: step.shows!, onReject: step.onReject ?? '' }
      if (step.type === 'parallel') return { ...common, type: step.type, branches: step.branches }
      if (step.type === 'condition') {
        const files = filesBefore(workflow, step.id).map((f) => f.path)
        const decides = workflow.steps.find((s) => s.id === step.decides)
        const shows = decides && isAi(decides) ? output(decides) : (files.at(-1) ?? '')
        return { ...common, type: step.type, branches: step.branches, decides: step.decides, shows }
      }
      return { ...common, type: 'ai', writes: step.writes, ...whoOf(step, have.connections), failures: 0, allowed: [], changes: [], commands: 0, answers: [] }
    })
    // Says so now, and not only when the first step that changes something begins.
    if (workflow.steps.some(changesProject) && !(await lookAt(workflow.folder)).git) {
      throw new Error('The project folder has no Git commits, so steps can only read it. Make a first commit, or remove the tools that edit files and run commands.')
    }
    const snapshot = { version: 1 as const, workflow, ...(await given(workflowId, workflow, have.skills)) }
    return runner.start(workflowId, snapshot, steps, await inputOf(workflowId, workflow, answers, by), by)
  }

  async function startRun(workflowId: string, answers: string[], by: Run['by']): Promise<Run> {
    if (isActive(workflowId)) throw new Error('This workflow is already running.')
    starting.add(workflowId)
    try {
      return await begin(workflowId, answers, by)
    } finally {
      starting.delete(workflowId)
    }
  }

  // News for the person

  /** What each running run already told the person: the questions of its steps, and the steps that cannot go on. */
  const seen = new Map<string, Set<string>>()
  /** Returns true the first time a run reports this. */
  function isNews(run: string, what: string): boolean {
    const known = seen.get(run) ?? new Set()
    seen.set(run, known)
    return !known.has(what) && known.add(what).size > 0
  }

  function asked({ workflowId, runId, stepId, asks }: Live): void {
    const key = `${workflowId}/${runId}`
    if (!asks.filter((a) => isNews(key, `ask ${a.id}`)).length) return
    void runs.load({ workflowId, id: runId }).then((run) => {
      const step = run?.steps.find((s) => s.id === stepId)
      if (run && step) needed(run, step)
    }, () => {})
  }

  const needed = (run: Run, step: StepState): void =>
    desktop.tell({ title: `${run.name} needs you`, text: `Step: ${step.name}`, urgent: true, run: { workflowId: run.workflowId, id: run.id } })

  const stuckAt = (step: StepState): string => `stuck ${step.id} ${step.startedAt}`

  /** Tells about a branch that waits or failed while others still run. Otherwise the person would only hear of it at the end. */
  function held(run: Run): void {
    if (isHeld(run)) for (const step of stuckSteps(run)) if (isNews(runKey(run), stuckAt(step))) needed(run, step)
  }

  /** A run stands still. Tells the person, tidies up, and lets the schedule go on. */
  async function ended(run: Run): Promise<void> {
    const stuck = stuckSteps(run)
    const told = stuck.length > 0 && stuck.every((s) => !isNews(runKey(run), stuckAt(s)))
    seen.delete(runKey(run))
    const ref = { workflowId: run.workflowId, id: run.id }
    const at = run.steps.find((s) => s.status === run.status)
    const urgent = run.status === 'waiting' || run.status === 'failed'
    const quiet = told || run.status === 'stopped' || (run.by === 'schedule' && run.idle)
    const what = run.status === 'waiting' ? 'needs you' : run.status === 'failed' ? 'could not finish' : 'is done'
    if (!quiet) desktop.tell({ title: `${run.name} ${what}`, text: urgent && at ? `Step: ${at.name}` : '', urgent, run: ref })
    if (run.idle) await tidy(run.workflowId).catch(() => {}) // Only costs space. The next run tries again.
    await schedules.refresh()
  }

  /** A schedule can find nothing to do hundreds of times a day. Only the newest of those runs stays. */
  async function tidy(workflowId: string): Promise<void> {
    const idle = (await runs.list(workflowId)).filter((r) => r.idle && r.status === 'done' && r.by === 'schedule' && !r.suggestions.some((s) => s.status === 'open'))
    for (const { id } of idle.slice(1)) {
      await runs.remove({ workflowId, id })
      desktop.send('gone', { workflowId, id })
    }
  }

  // Skills

  /** The workflows that would miss this skill. One that has its own skill with the same name does not. */
  async function usersOf({ name, owner }: SkillRef): Promise<StoredWorkflow[]> {
    const all = await library.list()
    return (await workflows.list()).workflows.filter((w) => usesSkill(w, name) && skillsFor(all, w.id).some((s) => s.name === name && s.owner === owner))
  }

  async function runOf(ref: RunRef): Promise<Run> {
    const run = await runs.load(ref)
    if (!run) throw new Error('This run is not in its folder any more.')
    return run
  }

  const isActive = (workflowId: string): boolean => starting.has(workflowId) || runner.isGoing(workflowId)

  // Export

  async function exported(id: string | null): Promise<{ name: string; text: string }> {
    const all = (await workflows.list()).workflows
    const chosen = id === null ? all : all.filter((w) => w.id === id)
    if (!chosen.length) throw new Error('There is no workflow to export yet.')
    const general = id === null ? { instructions: await settings.general(), services: await services.list() } : null
    const skills = await withFiles(skillsToExport(chosen, await library.list(), id === null))
    const text = exportText(chosen, await settings.connections(), skills, general, new Date())
    return { name: `${id === null ? 'all-workflows' : slug(chosen[0]!.name, 'workflow')}.json`, text }
  }

  const api: Api = {
    async load() {
      await schedules.refresh() // The person may have changed a file in an editor.
      const [{ workflows: list, broken }, connections, known, skills, runList, general] = await Promise.all([
        workflows.list(),
        views(),
        services.list(),
        library.list(),
        runs.list(),
        settings.general()
      ])
      const templates = TEMPLATES.map(({ id, name, about }) => ({ id, name, about }))
      const now = { lives: runner.lives(), schedules: schedules.view() }
      return { workflows: list, broken, connections, services: known, skills, templates, runs: runList, ...now, general, folder: dataDir }
    },

    createWorkflow: (workflow) => workflows.create(workflow),
    async createFromTemplate(id, name) {
      const template = TEMPLATES.find((t) => t.id === id)
      if (!template) throw new Error('This template does not exist.')
      const connections = await views()
      const connectionFor = (provider: string): string | null => connections.find((c) => c.provider === provider && c.ready)?.id ?? null
      const bundle = readBundle(template.text)
      // A skill that is here already stays as the person made it.
      const mine = (await library.list()).filter((s) => !s.owner)
      for (const { name, files } of bundle.skills) if (!mine.some((s) => sameName(s.name, name))) await library.addFiles({ name, owner: '' }, files)
      return workflows.create(fromTemplate(bundle, name, connectionFor))
    },
    async saveWorkflow(id, workflow) {
      await workflows.save(id, workflow)
      void schedules.refresh()
    },
    async removeWorkflow(id) {
      const workflow = await workflows.load(id)
      if (isActive(id)) throw new Error('This workflow is running. Stop the run first.')
      const code = (await runs.list()).some((r) => r.workflowId === id && r.project && !r.project.removed)
      const yes = await desktop.confirm({
        title: `Delete ${workflow?.name ?? id}?`,
        detail:
          'Its folder goes to the Recycle Bin, with all its runs and their files.' +
          (code ? ' The code that its runs wrote stays, in the folder "code" and on its branches.' : ''),
        yes: 'Delete'
      })
      if (yes) await desktop.trash(workflows.dir(id))
      void schedules.refresh()
      return yes
    },
    pickFolder: () => desktop.pickFolder('Pick the project folder'),
    lookAtFolder: (folder) =>
      lookAt(folder).catch((error: Error) => ({ folder, git: false, branch: '', dirty: false, problem: error.message })),
    async preview(id, workflow, stepId) {
      const step = workflow.steps.find((s) => s.id === stepId)
      if (!step || !isAi(step)) throw new Error('Pick a step of a model.')
      const have = await setup(id)
      const { skills, ...rest } = await given(id, workflow, have.skills)
      const model = have.connections.find((c) => c.id === step.connection)?.models.find((m) => m.id === step.model)
      const start = workflow.start.type === 'schedule' ? await inputOf(id, workflow, [], 'schedule') : '(What you enter at the start goes here.)'
      const files = step.reads.map((path) => ({ path, text: path === START_FILE ? start : `(The text of ${path.split('/').pop()} goes here.)` }))
      return buildPrompt({ ...rest, workflow, skills: skillsOf(workflow, step, skills, model?.tools !== false) }, step, files)
    },

    readSkill: (skill) => library.read(skill),
    async createSkill(skill, text) {
      if (skill.owner && !(await workflows.load(skill.owner))) throw new Error('This workflow is not in its folder any more.')
      await library.create(skill, text)
      return library.list()
    },
    async saveSkill(skill, text) {
      await library.save(skill, text)
      return library.list()
    },
    async importSkill(owner) {
      const folder = await desktop.pickFolder('Pick the folder of a skill')
      if (!folder) return null
      const added = await library.addFolder(folder, owner)
      return { added, skills: await library.list() }
    },
    async removeSkill(skill) {
      const used = (await usersOf(skill)).map((w) => w.name)
      const yes = await desktop.confirm({
        title: `Remove the skill ${skill.name}?`,
        detail: `${used.length ? `These workflows use it and cannot run until you remove it there too: ${used.join(', ')}. ` : ''}Its folder goes to the Recycle Bin.`,
        yes: 'Remove'
      })
      if (yes) await desktop.trash(library.dir(skill))
      return library.list()
    },

    notes: (workflowId) => memory.list(workflowId),
    async addNote(workflowId, text) {
      await memory.add(workflowId, text)
      return memory.list(workflowId)
    },
    saveNote: (workflowId, id, text) => memory.save(workflowId, id, text),
    async removeNote(workflowId, id) {
      await desktop.trash(memory.path(workflowId, id))
      return memory.list(workflowId)
    },

    async addConnection({ provider, signIn, key, address }) {
      const way = PROVIDERS[provider].signIn.find((s) => s.id === signIn)
      if (!way) throw new Error('Pick how to sign in.')
      const secret = key.trim()
      const place = signIn === 'url' ? { address: cleanAddress(address) } : provider === 'qwen' ? { address: qwenRegion(address).address } : {}
      // Two keys for one provider make sense, for example for work and for home. The rest would be the same thing twice.
      const same = (c: Connection): boolean => c.provider === provider && c.signIn === signIn && c.address === place.address
      const mine = signIn === 'key' ? undefined : (await settings.connections()).find(same)
      if (mine) throw new Error(`${mine.name} is already in the list.`)
      const found = await checked({ id: 'new', name: way.connection, provider, signIn, ...place, models: [] }, secret, true)
      return change(async (list) => {
        const name = unique(way.connection, list.map((c) => c.name))
        const id = unique(slug(name, provider), list.map((c) => c.id), '-')
        if (signIn === 'key') await secrets.set(id, secret)
        return [...list, { ...found, id, name }]
      })
    },
    async checkConnection(id, key, again = false) {
      const connection = (await settings.connections()).find((c) => c.id === id)
      if (!connection) throw new Error('This connection was removed.')
      const secret = key?.trim() || (await keyOf(connection))
      const { account, billing, models } = await checked(connection, secret, again)
      return change(async (list) => {
        if (connection.signIn === 'key' && key) await secrets.set(id, secret)
        return list.map((c) => (c.id === id ? { ...c, account, billing, models } : c))
      })
    },
    async removeConnection(id) {
      const connection = (await settings.connections()).find((c) => c.id === id)
      if (!connection) return views()
      const used = (await workflows.list()).workflows.flatMap((w) => w.steps).filter((s) => isAi(s) && s.connection === id).length
      const yes = await desktop.confirm({
        title: `Remove ${connection.name}?`,
        detail: [
          used ? `${used} ${used === 1 ? 'step uses it and needs' : 'steps use it and need'} another connection before the next run.` : '',
          connection.signIn === 'key' ? 'Its key is deleted from this computer.' : signsInOnPage(connection) ? 'Its sign-in is deleted from this computer.' : ''
        ]
          .filter(Boolean)
          .join(' '),
        yes: 'Remove'
      })
      if (!yes) return views()
      await connect(connection, '', signInDir(connection)).signOut?.()
      await secrets.remove(id)
      return change((list) => list.filter((c) => c.id !== id))
    },
    cancelConnection: async () => signingIn.cancel(),
    saveGeneral: (text) => settings.saveGeneral(text),
    startup: async () => desktop.startup.get(),
    async setStartup(on) {
      desktop.startup.set(on)
      return desktop.startup.get()
    },

    addService: (input) => reach((signal) => services.add(input, signal)),
    checkService: (id, input, again) => reach((signal) => services.check(id, input, again, signal)),
    cancelService: async () => connecting.cancel(),
    async removeService(id) {
      const service = (await services.list()).find((s) => s.id === id)
      if (!service) return services.list()
      const uses = (tools: Record<string, string>): boolean => Object.keys(tools).some((ref) => splitRef(ref).service === id)
      const used = (await workflows.list()).workflows.flatMap((w) => w.steps).filter((s) => isAi(s) && uses(s.tools)).length
      const yes = await desktop.confirm({
        title: `Remove ${service.name}?`,
        detail: [
          used ? `${used} ${used === 1 ? 'step uses its tools and cannot run' : 'steps use its tools and cannot run'} until you connect it again.` : '',
          service.signIn === 'none' ? '' : 'Its sign-in is deleted from this computer.'
        ]
          .filter(Boolean)
          .join(' '),
        yes: 'Remove'
      })
      if (yes) await services.remove(id)
      return services.list()
    },
    async setRules(id, rules) {
      await services.setRules(id, rules)
      return services.list()
    },

    startRun: (workflowId, answers) => startRun(workflowId, answers, 'person'),
    stopRun: (run) => runner.stop(run),
    async retryRun(ref, stepId, pick) {
      if (!pick) return runner.retry(ref, stepId)
      const have = await setup(ref.workflowId)
      const { workflow } = await runs.snapshot(ref)
      const step = workflow.steps.find((s) => s.id === stepId)
      const problem = step && isAi(step) ? stepProblem(workflow, { ...step, ...pick }, have) : null
      if (problem && ['model', 'effort', 'tools'].includes(problem.field)) throw new Error(problem.text)
      await runner.retry(ref, stepId, whoOf(pick, have.connections))
    },
    skipStep: (run, stepId) => runner.skip(run, stepId),
    chooseBranch: (run, stepId, branch) => runner.choose(run, stepId, branch),
    async answerRun(ref, stepId, answer) {
      const waiting = (await runOf(ref)).steps.find((s) => s.id === stepId)
      // The list of changes only shows what is in the code folder. Editing it would change nothing there.
      const fixed = waiting?.type === 'approval' && waiting.shows.endsWith(`/${CHANGES}`)
      await runner.answer(ref, stepId, answer.ok && fixed ? { ok: true } : answer)
    },
    decide: async (run, askId, decision) => runner.decide(run, askId, decision),
    async answerSuggestion(ref, id, text) {
      if ((await runOf(ref)).status === 'running') throw new Error('This run is still going. Decide when it is done.')
      if (text !== null && !(await memory.list(ref.workflowId)).some((note) => sameNote(note.text, text))) await memory.add(ref.workflowId, text)
      await runner.settle(ref, id, text === null ? 'declined' : 'kept')
    },
    async runFiles(ref, stepId) {
      const run = await runOf(ref)
      return run.steps.some((s) => s.id === stepId) ? runs.stepFiles(ref, stepId) : []
    },
    async readRunFile(ref, path) {
      const run = await runs.load(ref)
      const step = run?.steps.find((s) => path.startsWith(`${s.id}/`))
      const known = path === START_FILE || (step !== undefined && (await runs.stepFiles(ref, step.id)).includes(path))
      // A file that is not there yet is no reason for an error, as long as the step is going to write it.
      if (!known && !(step?.type === 'ai' && path === `${step.id}/${step.writes}`)) throw new Error('This file is not part of the run.')
      return runs.read(ref, path)
    },
    async removeCode(ref) {
      const run = await runOf(ref)
      if (!run.project || run.project.removed) return
      if (run.status === 'running') throw new Error('This run is still going. Stop it first.')
      const yes = await desktop.confirm({
        title: 'Remove the code folder of this run?',
        detail: `The branch ${run.project.branch} stays, with everything that was committed on it.${run.status === 'done' ? '' : ' The run cannot go on after this.'}`,
        yes: 'Remove'
      })
      if (!yes) return
      await removeCopy(run.project)
      run.project.removed = true
      await runs.save(run)
      desktop.send('run', run)
    },

    async exportFile(id) {
      const file = await exported(id)
      const keys = await Promise.all((await settings.connections()).map(keyOf))
      return { ...file, key: findKey(file.text, [...keys, ...(await services.secretValues())]) }
    },
    async saveExport(id) {
      const file = await exported(id)
      const path = await desktop.pickSave(file.name)
      if (path) await writeFile(path, file.text, 'utf8')
      return path
    },
    async openImport() {
      const path = await desktop.pickOpen()
      if (!path) return null
      if ((await stat(path)).size > 100_000_000) throw new Error('This file is too big to be an export from this app.')
      const bundle = readBundle(await readFile(path, 'utf8'))
      const preview = previewImport(basename(path), bundle, await local(await settings.connections()))
      importing = bundle
      return preview
    },
    async applyImport(choices) {
      if (!importing) throw new Error('Choose the file again.')
      const bundle = importing
      const ids: string[] = []
      await change(async (list) => {
        const plan = applyImport(bundle, choices, await local(list))
        for (const { name, files } of plan.skills) await library.addFiles({ name, owner: '' }, files)
        for (const { replaces, workflow, skills } of plan.save) {
          const owner = replaces ?? (await workflows.create(workflow)).id
          for (const { name, files } of skills) await library.addFiles({ name, owner }, files)
          if (replaces) await workflows.save(replaces, workflow)
          ids.push(owner)
        }
        if (plan.general) {
          await settings.saveGeneral(plan.general.instructions)
          for (const { id, tools } of await services.list()) {
            const rules = tools.flatMap((t) => plan.general!.toolRules[toolRef(id, t.name)] ? [[t.name, plan.general!.toolRules[toolRef(id, t.name)]!] as const] : [])
            if (rules.length) await services.setRules(id, Object.fromEntries(rules))
          }
        }
        return [...list, ...plan.add]
      })
      importing = null
      void schedules.refresh() // A schedule that was on may be replaced by one that is off.
      return ids
    },

    async openFolder({ workflowId, id, code, skill } = {}) {
      if (skill) return desktop.open(library.dir(skill))
      if (!workflowId) return desktop.open(dataDir)
      if (id && code) return desktop.open((await runOf({ workflowId, id })).project?.folder ?? codeDir)
      return desktop.open(id ? runs.dir({ workflowId, id }) : workflows.dir(workflowId))
    }
  }

  return {
    api,
    schedules,
    async resume() {
      for (const run of await runs.list()) {
        // One damaged run must not keep the others from going on.
        if (run.status === 'running') await runner.resume(run).catch(() => {})
      }
      await schedules.begin()
    },
    isRunning: () => runner.isGoing(),
    async close() {
      const quiet = schedules.end()
      connecting.cancel()
      signingIn.cancel()
      await Promise.all([runner.close(), quiet])
    }
  }
}

