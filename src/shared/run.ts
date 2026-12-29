import { z } from 'zod'
import { Billing } from './connection'
import { In } from './flow'
import { SkillCopy } from './skill'
import { Id, Workflow } from './workflow'

/** Something a step did outside its run, or was about to do when the app lost track of it. */
export const Change = z.object({
  at: z.string(),
  title: z.string(),
  detail: z.string(),
  /** "sent" means that nobody knows how it ended. */
  status: z.enum(['sent', 'done', 'failed'])
})
export type Change = z.infer<typeof Change>

const Common = z.object({
  id: Id,
  name: z.string(),
  in: In,
  status: z.enum(['pending', 'running', 'waiting', 'done', 'failed', 'skipped', 'stopped']),
  startedAt: z.string().optional(),
  endedAt: z.string().optional(),
  error: z.string().optional(),
  /** How often the app closed while this step was running. */
  interrupted: z.number().default(0),
  /** How often the step was repeated. The results of each earlier round are in the folder round-1, round-2 and so on. */
  rounds: z.number().default(0),
  /** True when the step found nothing to do, so what comes after it in its branch did not run. */
  nothing: z.boolean().optional()
})

/** A question of a step. The answer is '' when the person left it open. */
export const Answered = z.object({ question: z.string(), answer: z.string() })
export type Answered = z.infer<typeof Answered>

export const AiState = Common.extend({
  type: z.literal('ai'),
  writes: z.string(),
  // Who does the step. Kept here so that old runs still read well after a connection is removed.
  connection: z.string(),
  connectionName: z.string(),
  provider: z.string(),
  billing: Billing,
  model: z.string(),
  modelName: z.string(),
  effort: z.string().nullable(),
  /** False when the model cannot use tools. */
  tools: z.boolean().default(true),

  // Everything this step has used so far, over all its rounds. The cost is null when a price is not known.
  costUsd: z.number().nullable().optional(),
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),

  /** How often in a row this step found problems in the work it checks. */
  failures: z.number().default(0),
  /** The tools the person allowed for the rest of this step. */
  allowed: z.array(z.string()).default([]),
  /** What it did outside the run, for example a comment it added somewhere. */
  changes: z.array(Change).default([]),
  /** How many commands it ran in the project folder. Nobody can know what a command does, so this counts as a change too. */
  commands: z.number().default(0),
  /** What it asked the person, over all its rounds. */
  answers: z.array(Answered).default([]),
  /** Set when the step has to be done again: who sent it back, its earlier result, and what has to change. */
  again: z.object({ by: z.string(), result: z.string(), notes: z.array(z.string()) }).optional()
})
export type AiState = z.infer<typeof AiState>

export const ApprovalState = Common.extend({
  type: z.literal('approval'),
  shows: z.string(),
  /** '' when there is no step to repeat from. */
  onReject: z.string()
})
export type ApprovalState = z.infer<typeof ApprovalState>

/** Running while one of its branches is not over. */
export const ParallelState = Common.extend({ type: z.literal('parallel'), branches: z.array(z.string()) })
export type ParallelState = z.infer<typeof ParallelState>

/** Its name is the question. Waiting while the person has to answer it, and running while the chosen branch is not over. */
export const ConditionState = Common.extend({
  type: z.literal('condition'),
  branches: z.array(z.string()),
  /** The step that answers the question, or null when the person does. */
  decides: z.string().nullable(),
  /** The file with the answer, or the one that helps the person to answer. '' when there is none. */
  shows: z.string(),
  /** The branch that was picked. The steps in the others are skipped. */
  chose: z.string().optional()
})
export type ConditionState = z.infer<typeof ConditionState>

// Runs from the first version have no type, because there was only one.
export const StepState = z.preprocess(
  (step) => (typeof step === 'object' && step && !('type' in step) ? { type: 'ai', ...step } : step),
  z.discriminatedUnion('type', [AiState, ApprovalState, ParallelState, ConditionState])
)
export type StepState = z.infer<typeof StepState>

/** The separate copy of the project folder that the steps of a run work in. */
export const ProjectCopy = z.object({
  /** The person's own folder. */
  source: z.string(),
  path: z.string(),
  /** Where the steps work. Inside `path` when the project is only one folder of a repository. */
  folder: z.string(),
  branch: z.string(),
  /** The commit the copy was made from, and the branch it was on. */
  base: z.string(),
  from: z.string(),
  /** True when the person's folder had changes that were not committed. The copy does not have them. */
  dirty: z.boolean(),
  /** Why the newest changes could not be committed. They are still in the folder. */
  problem: z.string().optional(),
  /** True after the person removed the folder. The branch is still there. */
  removed: z.boolean().optional()
})
export type ProjectCopy = z.infer<typeof ProjectCopy>

/** Something a step thinks later runs should know. It only counts once the person keeps it. */
export const Suggestion = z.object({
  id: z.string(),
  /** The name of the step. */
  step: z.string(),
  text: z.string(),
  status: z.enum(['open', 'kept', 'declined'])
})
export type Suggestion = z.infer<typeof Suggestion>

export const Run = z.object({
  version: z.literal(1),
  id: Id,
  workflowId: Id,
  name: z.string(),
  status: z.enum(['running', 'waiting', 'failed', 'stopped', 'done']),
  startedAt: z.string(),
  endedAt: z.string().optional(),
  /** Who started it. */
  by: z.enum(['person', 'schedule']).default('person'),
  /** True when a step found that there was nothing to do, so the run ended early. */
  idle: z.boolean().optional(),
  suggestions: z.array(Suggestion).default([]),
  project: ProjectCopy.optional(),
  steps: z.array(StepState)
})
export type Run = z.infer<typeof Run>

/** The copy a run works from, so that later edits do not change a run that already started. */
export const Snapshot = z.object({
  version: z.literal(1),
  general: z.string(),
  workflow: Workflow,
  /** Every skill that a step of this run can use. */
  skills: z.array(SkillCopy).default([]),
  /** The notes of the workflow. */
  memory: z.array(z.string()).default([]),
  /** What earlier runs suggested to remember, and the person did not keep. */
  suggested: z.array(z.string()).default([])
})
export type Snapshot = z.infer<typeof Snapshot>

/** Something a model wants to do that the person has to look at first. */
export interface Ask {
  id: string
  /** The tool, as "service.tool". */
  tool: string
  title: string
  /** What exactly would happen, such as the text of a comment. `name` is set when the person may change the value first. */
  fields: { label: string; value: string; name?: string }[]
  /** Something the app itself found out that the person should look at twice. */
  warning?: string
  /** False when the person has to look every time. */
  canRepeat: boolean
  /** Set for questions that the person answers, and not for something that the model wants to do. */
  form?: Form
}

/** Questions of a service or of the model itself. The app only passes on the answers. */
export interface Form {
  text: string
  /** True when the model asks. The person can then leave a question open, or write an own answer instead of a choice. */
  byModel?: boolean
  fields: FormField[]
}

export interface FormField {
  name: string
  label: string
  hint: string
  kind: 'text' | 'number' | 'yesno' | 'one' | 'many'
  /** What to choose from, for "one" and "many". */
  options: { value: string; label: string }[]
  required: boolean
}
export type FormAnswers = Record<string, string | number | boolean | string[]>

/** `changes` has the fields that the person changed, by name. `answers` belong to a form. */
export type Decision = { allow: true; always: boolean; changes?: Record<string, string>; answers?: FormAnswers } | { allow: false; reason: string }

/** What a running step is doing right now. Only shown on screen, never saved. Each step that runs has its own. */
export interface Live {
  workflowId: string
  runId: string
  stepId: string
  text: string
  notice: string
  /** What the step is waiting for the person to answer. */
  asks: Ask[]
}

export const runKey = (run: { workflowId: string; id: string }): string => `${run.workflowId}/${run.id}`

/** Whether a step needs nothing more. */
export const isOver = (step: Pick<StepState, 'status'>): boolean => step.status === 'done' || step.status === 'skipped'

/** Whether a step cannot go on without the person. */
export const isStuck = (step: Pick<StepState, 'status'>): boolean => ['waiting', 'failed', 'stopped'].includes(step.status)

/** The steps that need the person. While a run is still being stopped, its stopped steps are not among them yet. */
export const stuckSteps = (run: Run): StepState[] => run.steps.filter((s) => isStuck(s) && (run.status !== 'running' || s.status !== 'stopped'))

/** Whether one branch needs the person while a model still works in another one. */
export const isHeld = (run: Run): boolean =>
  run.status === 'running' && run.steps.some((s) => s.type === 'ai' && s.status === 'running') && stuckSteps(run).length > 0
