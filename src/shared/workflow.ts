import { z } from 'zod'
import type { ConnectionView } from './connection'
import {
  Branches,
  In,
  MAX_BRANCHES,
  arrange,
  branchKey,
  canGoBack,
  comesBefore,
  following,
  inPlace,
  insertAt,
  inside,
  isBlock,
  samePlace,
  spots,
  type Place,
  type Spot
} from './flow'
import { Every, type Timing } from './schedule'
import type { SkillView } from './skill'
import { PROJECT, PROJECT_EDIT, PROJECT_RUN, findTool, splitRef, words, type ServiceView } from './tool'

/** Holds what the person typed when they pressed Run, or when a schedule started the run. Any step can read it. */
export const START_FILE = 'start/input.md'
/** What a step changed in the project folder. The app writes it next to the step's own file. */
export const CHANGES = 'changes.diff'
/** What a step asked the person, with the answers. The app writes this one, too. */
export const ANSWERS = 'your-answers.md'

/** Names that Windows keeps for itself. */
export const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)$/i

/** Turns a name into a short text that is safe as a folder name on Windows. */
export function slug(name: string, fallback: string): string {
  const clean = name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
  const text = [...clean].slice(0, 40).join('').replace(/^-+|-+$/g, '')
  if (!text) return fallback
  return RESERVED.test(text) || text === 'start' ? `${text}-1` : text
}

/** Adds a number to a name until nothing else has it. Upper and lower case count as the same. */
export function unique(name: string, taken: Iterable<string>, join = ' '): string {
  const used = new Set([...taken].map((t) => t.toLowerCase()))
  let result = name
  for (let n = 2; used.has(result.toLowerCase()); n++) result = `${name}${join}${n}`
  return result
}

/** Says what is wrong with a file name, or returns '' when it is fine. */
export function fileNameProblem(name: string): string {
  if (!name.trim()) return 'Enter a file name.'
  if (name.length > 80) return 'Use a shorter file name.'
  if (/[<>:"/\\|?*\u0000-\u001f]/.test(name)) return 'A file name cannot contain < > : " / \\ | ? *'
  if (/^[. ]|[. ]$/.test(name)) return 'A file name cannot start or end with a dot or a space.'
  if (RESERVED.test(name.split('.')[0]!)) return 'Windows does not allow this file name.'
  if (name.toLowerCase() === 'prompt.md') return 'The app uses prompt.md itself. Pick another name.'
  return ''
}

export const Id = z
  .string()
  .max(60)
  .regex(/^[\p{L}\p{M}\p{N}]+(-[\p{L}\p{M}\p{N}]+)*$/u)
  .refine((id) => !RESERVED.test(id))

const StepId = Id.refine((id) => id !== 'start')
const Name = z.string().trim().min(1).max(120)

/** A model does something and writes a file. */
export const AiStep = z.object({
  id: StepId,
  type: z.literal('ai'),
  name: Name,
  in: In,
  connection: z.string().nullable(),
  model: z.string().nullable(),
  effort: z.string().nullable(),
  instructions: z.string(),
  reads: z.array(z.string()),
  writes: z.string().refine((name) => !fileNameProblem(name)),
  /** The tools this step can use, each as "service.tool". For the step, no other tool exists. */
  tools: z.record(z.string(), z.enum(['allow', 'ask'])).default({}),
  /** The skills this step works with, by name. It gets their full text. */
  skills: z.array(z.string()).default([]),
  /** True when the model may ask the person something while it works. */
  asks: z.boolean().default(false),
  /** True when the run ends after this step if there is nothing to do, for example because no email came. */
  mayEnd: z.boolean().default(false),
  /** Set when this step checks earlier work. If it finds problems, the run goes back to the step `goTo`. */
  onFail: z
    .object({ goTo: z.string(), maxTimes: z.number().int().min(1).max(10) })
    .nullable()
    .default(null),
  limits: z.object({
    maxMinutes: z.number().min(1).max(1440),
    maxCostUsd: z.number().min(0.01).max(1000)
  })
})
export type AiStep = z.infer<typeof AiStep>

/** The run waits until the person has read a file and answered. */
export const ApprovalStep = z.object({
  id: StepId,
  type: z.literal('approval'),
  name: Name,
  in: In,
  shows: z.string().nullable(),
  /** The step to repeat from when the person sends it back. null when there is none, so the person can only approve. */
  onReject: z.string().nullable()
})
export type ApprovalStep = z.infer<typeof ApprovalStep>

/** Runs all its branches at the same time. The step after it starts when all of them are done. */
export const ParallelStep = z.object({ id: StepId, type: z.literal('parallel'), name: Name, in: In, branches: Branches })
export type ParallelStep = z.infer<typeof ParallelStep>

/** Asks a question, and runs only the branch that has the answer as its name. */
export const ConditionStep = z.object({
  id: StepId,
  type: z.literal('condition'),
  /** The question. */
  name: Name,
  in: In,
  /** The earlier step that answers the question at the end of its file. null when the person answers it. */
  decides: z.string().nullable(),
  branches: Branches
})
export type ConditionStep = z.infer<typeof ConditionStep>

export const Step = z.discriminatedUnion('type', [AiStep, ApprovalStep, ParallelStep, ConditionStep])
export type Step = z.infer<typeof Step>
export type Block = ParallelStep | ConditionStep
export const isAi = (step: Step): step is AiStep => step.type === 'ai'

/** The person starts it and can be asked something first, or it starts by itself. */
export const Start = z.discriminatedUnion('type', [
  z.object({ type: z.literal('manual'), fields: z.array(z.string().trim().min(1).max(200)).max(10) }),
  z.object({
    type: z.literal('schedule'),
    every: Every,
    at: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/).default('08:00'),
    /** When the person turned the schedule on, or null while it is off. Never part of an export. */
    since: z.string().nullable().default(null)
  })
])
export type Start = z.infer<typeof Start>

export const Workflow = z
  .object({
    name: Name,
    instructions: z.string(),
    /** The project folder on this computer, or ''. Never part of an export. */
    folder: z.string().default(''),
    /** The skills that every step can open when it needs them, by name. */
    skills: z.array(z.string()).default([]),
    /** Whether the steps may suggest what to remember for later runs. */
    memory: z.boolean().default(false),
    start: Start,
    steps: z.array(Step).max(100)
  })
  .refine((w) => new Set(w.steps.map((s) => s.id)).size === w.steps.length, {
    message: 'Two steps have the same id.',
    path: ['steps']
  })
  .refine((w) => arrange(w.steps).every((s, i) => s === w.steps[i]) && arrange(w.steps).length === w.steps.length, {
    message: 'A step is in a branch that does not exist, or not next to the other steps of its branch.',
    path: ['steps']
  })
export type Workflow = z.infer<typeof Workflow>
export type StoredWorkflow = Workflow & { id: string }

export const DEFAULT_LIMITS: AiStep['limits'] = { maxMinutes: 20, maxCostUsd: 2 }
export const DEFAULT_TRIES = 3

export const output = (step: Pick<AiStep, 'id' | 'writes'>): string => `${step.id}/${step.writes}`

export const usesProject = (step: Step): boolean =>
  isAi(step) && Object.keys(step.tools).some((ref) => splitRef(ref).service === PROJECT)
/** Whether the workflow or one of its steps has this skill. */
export const usesSkill = (workflow: Workflow, name: string): boolean => [workflow, ...workflow.steps.filter(isAi)].some((x) => x.skills.includes(name))
export const changesProject = (step: Step): boolean => isAi(step) && (PROJECT_EDIT in step.tools || PROJECT_RUN in step.tools)

/** What to ask before a run starts. */
export const questions = ({ start }: Pick<Workflow, 'start'>): string[] => (start.type === 'manual' ? start.fields : [])
const hasStartFile = (workflow: Workflow): boolean => workflow.start.type === 'schedule' || questions(workflow).length > 0

/** The files a step can read: what is known at the start, and what earlier steps write. */
export function filesBefore(workflow: Workflow, stepId: string): { path: string; name: string; from: string }[] {
  const name = workflow.start.type === 'schedule' ? 'When it ran last' : 'What you enter at the start'
  const start = hasStartFile(workflow) ? [{ path: START_FILE, name, from: '' }] : []
  const written = aiBefore(workflow, stepId).flatMap((s) => [
    { path: output(s), name: s.writes, from: s.name },
    ...(s.asks ? [{ path: `${s.id}/${ANSWERS}`, name: ANSWERS, from: s.name }] : []),
    ...(changesProject(s) ? [{ path: `${s.id}/${CHANGES}`, name: CHANGES, from: s.name }] : [])
  ])
  return [...start, ...written]
}

/** The steps of models that are over before this step starts. What runs next to it in another branch is not one of them. */
export function aiBefore({ steps }: Workflow, stepId: string): AiStep[] {
  const step = steps.find((s) => s.id === stepId)
  return step ? steps.filter((s): s is AiStep => isAi(s) && comesBefore(steps, s, step)) : []
}

/** The newest of these steps: the one right before this step, or one for each branch that comes together here. */
function rightBefore(workflow: Workflow, stepId: string): AiStep[] {
  const all = aiBefore(workflow, stepId)
  return all.filter((s) => !all.some((later) => comesBefore(workflow.steps, s, later)))
}

/** The steps that this one can send the run back to. */
export function backTo(workflow: Workflow, stepId: string): AiStep[] {
  const step = workflow.steps.find((s) => s.id === stepId)
  return step ? aiBefore(workflow, stepId).filter((s) => canGoBack(workflow.steps, step, s)) : []
}

/** The conditions whose question this step answers at the end of its file. */
export const questionsFor = ({ steps }: Pick<Workflow, 'steps'>, stepId: string): ConditionStep[] =>
  steps.filter((s): s is ConditionStep => s.type === 'condition' && s.decides === stepId)

export interface Problem {
  field: 'model' | 'effort' | 'instructions' | 'files' | 'skills' | 'tools' | 'asks' | 'folder' | 'check' | 'shows' | 'back' | 'question' | 'decides' | 'branches'
  text: string
  /** A few words for the step in the diagram. */
  short: string
}

/** What is connected on this computer. */
export interface Setup {
  connections: ConnectionView[]
  services: ServiceView[]
  /** Only the ones that this workflow can use. */
  skills: SkillView[]
}

/** Says why no step of a workflow can run yet, or returns null. */
export const workflowProblem = (workflow: Workflow, setup: Setup): Problem | null => skillProblem(workflow.skills, setup)

function skillProblem(names: string[], { skills }: Setup): Problem | null {
  for (const name of names) {
    const skill = skills.find((s) => s.name === name)
    const text = skill ? skill.problem && `The skill ${name} cannot be used. ${skill.problem}` : `There is no skill called ${name}. Remove it here, or add it on the Skills screen.`
    if (text) return { field: 'skills', text, short: 'Check skills' }
  }
  return null
}

/** Says why a step cannot run yet, or returns null when it is ready. */
export function stepProblem(workflow: Workflow, step: Step, setup: Setup): Problem | null {
  if (isBlock(step)) return blockProblem(workflow, step)
  const files = filesBefore(workflow, step.id).map((f) => f.path)
  const targets = backTo(workflow, step.id).map((s) => s.id)
  if (step.type === 'approval') {
    if (!step.shows) return { field: 'shows', text: 'Pick the file to show you.', short: 'Pick a file' }
    if (!files.includes(step.shows)) return { field: 'shows', text: `No earlier step writes ${step.shows}.`, short: 'Pick a file' }
    if (step.onReject ? !targets.includes(step.onReject) : targets.length) {
      return { field: 'back', text: 'Pick the step to repeat from.', short: 'Pick a step' }
    }
    return null
  }
  const pick = pickProblem(step, setup.connections)
  if (pick) return pick
  if (!step.instructions.trim()) {
    return { field: 'instructions', text: 'Write instructions for this step.', short: 'No instructions yet' }
  }
  const missing = step.reads.find((path) => !files.includes(path))
  if (missing) return { field: 'files', text: `No earlier step writes ${missing}. Clear it here.`, short: 'Check files' }
  const skills = skillProblem(step.skills, setup)
  if (skills) return skills
  const tools = toolProblem(workflow, step, setup) ?? askProblem(step, setup)
  if (tools) return tools
  if (step.onFail && !targets.includes(step.onFail.goTo)) {
    return { field: 'check', text: 'Pick an earlier step to go back to.', short: 'Pick a step' }
  }
  return null
}

function blockProblem(workflow: Workflow, step: Block): Problem | null {
  const empty = step.branches.filter((branch) => !inPlace(workflow.steps, { step: step.id, branch }).length)
  if (step.type === 'parallel') {
    if (!empty.length) return null
    return { field: 'branches', text: `Add a step to "${empty[0]}" with + in the diagram.`, short: 'Empty branch' }
  }
  if (NEW_QUESTION.test(step.name)) return { field: 'question', text: 'Write the question. Its answer decides how the run goes on.', short: 'Write the question' }
  if (step.decides && !aiBefore(workflow, step.id).some((s) => s.id === step.decides)) {
    return { field: 'decides', text: 'Pick who answers the question.', short: 'Pick who answers' }
  }
  // One empty branch is fine. For that answer, the run goes on after the condition.
  if (empty.length < step.branches.length) return null
  return { field: 'branches', text: 'Add a step to at least one answer with + in the diagram.', short: 'No steps yet' }
}

function askProblem(step: AiStep, { connections }: Setup): Problem | null {
  if (!step.asks) return null
  const model = connections.find((c) => c.id === step.connection)!.models.find((m) => m.id === step.model)!
  if (model.tools === false) return { field: 'asks', text: `${model.name} cannot ask you questions. Pick another model, or turn this off.`, short: 'Cannot ask' }
  if (step.writes.toLowerCase() !== ANSWERS) return null
  return { field: 'asks', text: `The app writes ${ANSWERS} itself in this step. Pick another name under Files.`, short: 'Rename its file' }
}

function toolProblem(workflow: Workflow, step: AiStep, { connections, services }: Setup): Problem | null {
  const field = 'tools'
  const refs = Object.keys(step.tools)
  for (const ref of refs) {
    const { service, tool } = findTool(services, ref)
    const { service: id, tool: name } = splitRef(ref)
    if (!service) return { field, text: `Connect ${words(id)} on the Tools screen, or remove its tools here.`, short: `Connect ${words(id)}` }
    if (!service.ready) return { field, text: `Sign in to ${service.name} on the Tools screen first.`, short: `Sign in to ${service.name}` }
    if (!tool) return { field, text: `${service.name} has no tool called ${name}. Remove it here.`, short: 'Check tools' }
    if (tool.rule === 'block') {
      return { field, text: `"${tool.title}" is blocked on the Tools screen. Remove it here, or change its rule there.`, short: 'Tool blocked' }
    }
  }
  if (!refs.length) return null
  const connection = connections.find((c) => c.id === step.connection)!
  const model = connection.models.find((m) => m.id === step.model)!
  if (model.tools === false) return { field, text: `${model.name} cannot use tools. Pick another model, or remove the tools.`, short: 'No tools' }
  if (!usesProject(step)) return null
  if (!workflow.folder) return { field: 'folder', text: 'Pick the project folder of this workflow first.', short: 'Pick a folder' }
  if (step.writes.toLowerCase() === CHANGES) {
    return { field, text: `The app writes ${CHANGES} itself in this step. Pick another name under Files.`, short: 'Rename its file' }
  }
  return null
}

/** Checks only the connection, model and effort. */
export function pickProblem(pick: Pick<AiStep, 'connection' | 'model' | 'effort'>, connections: ConnectionView[]): Problem | null {
  const connection = connections.find((c) => c.id === pick.connection)
  if (!connection) return { field: 'model', text: 'Pick a connection.', short: 'Pick a model' }
  if (!connection.ready) {
    return { field: 'model', text: `Sign in to ${connection.name} on the Models screen first.`, short: 'Sign in first' }
  }
  const model = connection.models.find((m) => m.id === pick.model)
  if (!model) {
    const text = pick.model ? `${pick.model} is not available on ${connection.name}. Pick a model.` : 'Pick a model.'
    return { field: 'model', text, short: 'Pick a model' }
  }
  if (!model.efforts.length || model.efforts.includes(pick.effort ?? '')) return null
  const text = pick.effort ? `${model.name} has no ${pick.effort} level. Pick one of these.` : 'Pick an effort.'
  return { field: 'effort', text, short: 'Pick an effort' }
}

// The functions below change a workflow. Each returns a new one and keeps the links between steps correct.

/**
 * Repairs links to steps and files that are gone or come later now. A step left without files reads the step before it, and
 * a way back that is gone leads to the step before it too.
 */
function relink(workflow: Workflow): Workflow {
  return {
    ...workflow,
    steps: workflow.steps.map((step): Step => {
      if (step.type === 'parallel') return step
      const newest = rightBefore(workflow, step.id)
      if (step.type === 'condition') {
        if (!step.decides || aiBefore(workflow, step.id).some((s) => s.id === step.decides)) return step
        return { ...step, decides: newest.at(-1)?.id ?? null }
      }
      const files = filesBefore(workflow, step.id).map((f) => f.path)
      const targets = backTo(workflow, step.id)
      const target = (id: string | null): string | null => (targets.some((s) => s.id === id) ? id : (targets.at(-1)?.id ?? null))
      if (step.type === 'approval') {
        const shows = step.shows && files.includes(step.shows) ? step.shows : newest.length ? output(newest.at(-1)!) : null
        return { ...step, shows, onReject: target(step.onReject) }
      }
      const kept = step.reads.filter((path) => files.includes(path))
      const lostAll = kept.length < step.reads.length && !kept.length
      const goTo = step.onFail && target(step.onFail.goTo)
      return { ...step, reads: lostAll ? newest.map(output) : kept, onFail: step.onFail && goTo ? { ...step.onFail, goTo } : null }
    })
  }
}

export function editStep(workflow: Workflow, id: string, change: Partial<AiStep> | Partial<ApprovalStep> | Partial<ConditionStep>): Workflow {
  return { ...workflow, steps: workflow.steps.map((s) => (s.id === id ? ({ ...s, ...change } as Step) : s)) }
}

/** Adds or removes tools. Later steps may read the changes of a step that works on the project, so links are checked too. */
export const setTools = (workflow: Workflow, id: string, tools: AiStep['tools']): Workflow => relink(editStep(workflow, id, { tools }))

/** Lets a step ask the person, or not. Later steps may read the answers, so links are checked too. */
export const setAsks = (workflow: Workflow, id: string, asks: boolean): Workflow => relink(editStep(workflow, id, { asks }))

type Pick3 = Pick<AiStep, 'connection' | 'model' | 'effort'>

export function addStep(workflow: Workflow, spot: Spot, pick: Pick3): { workflow: Workflow; id: string } {
  const name = unique('New step', workflow.steps.map((s) => s.name))
  const id = unique(slug(name, 'step'), workflow.steps.map((s) => s.id), '-')
  const added = { ...workflow, steps: insertAt<Step>(workflow.steps, spot, newAiStep(id, name, spot.in, pick)) }
  // The steps right after the new one also read it, otherwise the new file would go unused.
  const next = rightAfter(added, id)
  const steps = added.steps.map((s) => (isAi(s) && next.includes(s) ? { ...s, reads: [...s.reads, output({ id, writes: `${id}.md` })] } : s))
  return { workflow: relink(editStep({ ...added, steps }, id, { reads: firstReads(added, id) })), id }
}

function newAiStep(id: string, name: string, place: Place, { connection, model, effort }: Pick3): AiStep {
  return {
    id,
    type: 'ai',
    name,
    in: place,
    connection,
    model,
    effort,
    instructions: '',
    reads: [],
    writes: `${id}.md`,
    tools: {},
    skills: [],
    asks: false,
    mayEnd: false,
    onFail: null,
    limits: { ...DEFAULT_LIMITS }
  }
}

/** What a new step reads: the results right before it, or what is known at the start. */
function firstReads(workflow: Workflow, id: string): string[] {
  const before = rightBefore(workflow, id)
  return before.length ? before.map(output) : hasStartFile(workflow) ? [START_FILE] : []
}

/** The steps of models that start as soon as this step is over. */
function rightAfter({ steps }: Workflow, id: string): AiStep[] {
  const firsts = (step: Step | null | undefined): AiStep[] => {
    if (!step) return []
    if (isBlock(step)) return step.branches.flatMap((branch) => firsts(inPlace(steps, { step: step.id, branch })[0]))
    return isAi(step) ? [step] : []
  }
  return firsts(following(steps, steps.find((s) => s.id === id)!))
}

const NEW_QUESTION = /^New question( \d+)?$/
const NEW_NAME = /^(New step|Approve .+|New question|At the same time)( \d+)?$/
const FIRST_BRANCHES = { parallel: ['Branch 1', 'Branch 2'], condition: ['Yes', 'No'] }

/** Whether a step with branches still has steps in them. */
export const hasInside = ({ steps }: Pick<Workflow, 'steps'>, id: string): boolean => steps.some((s) => s.in?.step === id)

/** Changes what happens at a step: a model works, the person approves, branches run at the same time, or a question picks one of them. */
export function setType(workflow: Workflow, id: string, type: Step['type'], pick: Pick3): Workflow {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step || step.type === type) return workflow
  const blocks = isBlock(step) && (type === 'parallel' || type === 'condition')
  // Steps in the branches would have nowhere to go.
  if (hasInside(workflow, id) && !blocks) return workflow
  const before = rightBefore(workflow, id).at(-1)
  const others = workflow.steps.filter((s) => s !== step).map((s) => s.name)
  const named = (name: string): { id: string; in: Place; name: string } => ({ id, in: step.in, name: NEW_NAME.test(step.name) ? unique(name, others) : step.name })
  let next: Step
  if (type === 'ai') next = { ...newAiStep(id, named('New step').name, step.in, pick), reads: firstReads(workflow, id) }
  else if (type === 'approval') {
    next = {
      ...named(before ? `Approve ${before.writes.replace(/\.[^.]+$/, '')}` : 'New step'),
      type,
      shows: before ? output(before) : null,
      onReject: backTo(workflow, id).at(-1)?.id ?? null
    }
  } else {
    const branches = blocks ? step.branches : FIRST_BRANCHES[type]
    if (type === 'parallel') next = { ...named('At the same time'), type, branches }
    else next = { ...named('New question'), type, decides: before?.id ?? null, branches }
  }
  const changed = relink({ ...workflow, steps: workflow.steps.map((s) => (s === step ? next : s)) })
  if (!blocks) return changed
  // Branches that still have the names they started with get the names that fit now.
  const [old, fresh] = type === 'parallel' ? [FIRST_BRANCHES.condition, FIRST_BRANCHES.parallel] : [FIRST_BRANCHES.parallel, FIRST_BRANCHES.condition]
  return old.reduce((w, name, i) => renameBranch(w, id, name, fresh[i]!), changed)
}

/** Removes a step. What was in its branches stays, one step after the other. */
export function removeStep(workflow: Workflow, id: string): Workflow {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step) return workflow
  return relink({ ...workflow, steps: workflow.steps.filter((s) => s !== step).map((s) => (s.in?.step === id ? { ...s, in: step.in } : s)) })
}

/** Moves a step to the next gap in the diagram, into and out of branches. A step with branches takes them along. */
export function moveStep(workflow: Workflow, id: string, by: -1 | 1): Workflow {
  const { steps } = workflow
  const step = steps.find((s) => s.id === id)
  if (!step) return workflow
  const siblings = inPlace(steps, step.in)
  const before = siblings[siblings.indexOf(step) - 1]?.id ?? null
  const taken = new Set(isBlock(step) ? step.branches.flatMap((branch) => inside(steps, { step: id, branch })) : [])
  const gaps = spots(steps.filter((s) => s !== step && !taken.has(s)))
  const to = gaps[gaps.findIndex((g) => samePlace(g.in, step.in) && g.after === before) + by]
  if (!to) return workflow
  return relink({ ...workflow, steps: insertAt(steps.filter((s) => s !== step), to, step) })
}

/** Says what is wrong with the name of a branch, or returns '' when it is fine. */
export function branchProblem(step: Block, old: string, name: string): string {
  if (!branchKey(name)) return 'Enter a name.'
  if (name.trim().length > 60) return 'Use a shorter name.'
  return step.branches.some((b) => b !== old && branchKey(b) === branchKey(name)) ? 'Another branch has this name.' : ''
}

export function renameBranch(workflow: Workflow, id: string, old: string, name: string): Workflow {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step || !isBlock(step) || !step.branches.includes(old) || branchProblem(step, old, name)) return workflow
  const next = name.trim()
  return {
    ...workflow,
    steps: workflow.steps.map((s): Step => {
      if (s === step) return { ...step, branches: step.branches.map((b) => (b === old ? next : b)) }
      return samePlace(s.in, { step: id, branch: old }) ? { ...s, in: { step: id, branch: next } } : s
    })
  }
}

export function addBranch(workflow: Workflow, id: string): Workflow {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step || !isBlock(step) || step.branches.length >= MAX_BRANCHES) return workflow
  const names = Array.from({ length: MAX_BRANCHES }, (_, i) => (step.type === 'parallel' ? `Branch ${i + 1}` : i ? `Other ${i + 1}` : 'Other'))
  const free = names.find((name) => !branchProblem(step, '', name))!
  return { ...workflow, steps: workflow.steps.map((s) => (s === step ? { ...step, branches: [...step.branches, free] } : s)) }
}

/** Removes an empty branch. Two always stay. */
export function removeBranch(workflow: Workflow, id: string, branch: string): Workflow {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step || !isBlock(step) || step.branches.length <= 2 || inPlace(workflow.steps, { step: id, branch }).length) return workflow
  return { ...workflow, steps: workflow.steps.map((s) => (s === step ? { ...step, branches: step.branches.filter((b) => b !== branch) } : s)) }
}

/** Points every link to a renamed step or file at its new name. */
function repoint(workflow: Workflow, path: (old: string) => string, id: (old: string) => string = (old) => old): Workflow {
  return {
    ...workflow,
    steps: workflow.steps.map((step): Step => {
      const s = { ...step, in: step.in && { ...step.in, step: id(step.in.step) } }
      if (s.type === 'approval') return { ...s, shows: s.shows && path(s.shows), onReject: s.onReject && id(s.onReject) }
      if (s.type === 'ai') return { ...s, reads: s.reads.map(path), onFail: s.onFail && { ...s.onFail, goTo: id(s.onFail.goTo) } }
      return s.type === 'condition' ? { ...s, decides: s.decides && id(s.decides) } : s
    })
  }
}

/** Changes the file a step writes, and every later step that uses it. */
export function renameOutput(workflow: Workflow, id: string, writes: string): Workflow {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step || !isAi(step) || fileNameProblem(writes)) return workflow
  const [old, next] = [output(step), output({ id, writes })]
  return editStep(repoint(workflow, (path) => (path === old ? next : path)), id, { writes })
}

/** Gives a step the id that fits its name, so its folder in each run is easy to recognize. */
export function matchIdToName(workflow: Workflow, id: string): { workflow: Workflow; id: string } {
  const step = workflow.steps.find((s) => s.id === id)
  if (!step) return { workflow, id }
  const next = unique(slug(step.name, 'step'), workflow.steps.filter((s) => s !== step).map((s) => s.id), '-')
  if (next === id) return { workflow, id }
  const renamed: Step = isAi(step) && step.writes === `${id}.md` ? { ...step, id: next, writes: `${next}.md` } : { ...step, id: next }
  const path = (old: string): string => {
    if (isAi(step) && isAi(renamed) && old === output(step)) return output(renamed)
    return old.startsWith(`${id}/`) ? `${next}${old.slice(id.length)}` : old
  }
  const steps = workflow.steps.map((s) => (s === step ? renamed : s))
  return { id: next, workflow: repoint({ ...workflow, steps }, path, (old) => (old === id ? next : old)) }
}

/** Changes how a workflow starts. The first steps read the file of the start as soon as there is one. */
export function setStart(workflow: Workflow, start: Start): Workflow {
  const next = relink({ ...workflow, start })
  if (hasStartFile(workflow) || !hasStartFile(next)) return next
  const first = (s: Step): s is AiStep => isAi(s) && !aiBefore(next, s.id).length && !s.reads.includes(START_FILE)
  return { ...next, steps: next.steps.map((s) => (first(s) ? { ...s, reads: [START_FILE, ...s.reads] } : s)) }
}

/** The schedule of a workflow while it is on. */
export const activeSchedule = ({ start }: Pick<Workflow, 'start'>): (Timing & { since: string }) | null =>
  start.type === 'schedule' && start.since ? { every: start.every, at: start.at, since: start.since } : null
