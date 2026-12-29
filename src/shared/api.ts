import type { ConnectionView, Provider, SignIn } from './connection'
import type { Decision, Live, Run } from './run'
import type { Note } from './memory'
import type { ScheduleView } from './schedule'
import type { SkillText, SkillView } from './skill'
import type { NewService, Rule, ServiceView } from './tool'
import type { StoredWorkflow, Workflow } from './workflow'

export type RunRef = Pick<Run, 'workflowId' | 'id'>
export type SkillRef = Pick<SkillView, 'name' | 'owner'>

export interface Loaded {
  workflows: StoredWorkflow[]
  /** Why some workflow folders could not be read. */
  broken: string[]
  connections: ConnectionView[]
  /** The project folder comes first, then everything the person connected. */
  services: ServiceView[]
  /** All of them, also those that belong to one workflow. */
  skills: SkillView[]
  /** The schedules that are on, by workflow. */
  schedules: Record<string, ScheduleView>
  templates: Template[]
  /** Newest first. */
  runs: Run[]
  lives: Live[]
  general: string
  folder: string
}

/** A workflow to start from. */
export interface Template {
  id: string
  name: string
  about: string
}

/** What the app knows about a project folder. `problem` says why no step can work in it. */
export interface FolderInfo {
  folder: string
  /** False when steps can only read it, because Git has no commit to start from. */
  git: boolean
  branch: string
  /** True when some changes are not committed. A run does not get those. */
  dirty: boolean
  problem?: string
}

/** The person's answer to a run that waits: go on, maybe with a changed file, or go back with notes. */
export type Answer = { ok: true; text?: string } | { ok: false; notes: string }

export interface NewConnection {
  provider: Provider
  signIn: SignIn
  key: string
  address: string
}

export interface ModelPick {
  connection: string | null
  model: string | null
  effort: string | null
}

export interface ExportFile {
  name: string
  text: string
  /** The first characters of something in the file that looks like a key, or ''. */
  key: string
}

/** What the person sees before anything is imported. */
export interface ImportPreview {
  file: string
  workflows: { name: string; steps: number; exists: boolean }[]
  connections: { id: string; name: string; address: string; leavesComputer: boolean; match: string | null; canAdd: boolean }[]
  general: boolean
  notes: string[]
}

export interface ImportChoices {
  /** For each workflow in the file, whether it replaces the one with the same name. */
  replace: boolean[]
  /** For each connection id in the file: the id of one of yours, 'new' to add it, or '' to choose later. */
  connections: Record<string, string>
  general: boolean
}

/** Everything the page can ask the app to do. Nothing here ever returns a key. */
export interface Api {
  load(): Promise<Loaded>

  createWorkflow(workflow: Workflow): Promise<StoredWorkflow>
  createFromTemplate(id: string, name: string): Promise<StoredWorkflow>
  saveWorkflow(id: string, workflow: Workflow): Promise<void>
  /** Asks first. Returns false when the person changed their mind. */
  removeWorkflow(id: string): Promise<boolean>
  /** Asks for a project folder. Returns null when the person cancelled. */
  pickFolder(): Promise<string | null>
  lookAtFolder(folder: string): Promise<FolderInfo>
  /** Exactly what the model of a step would get. Files that do not exist yet are only named. */
  preview(id: string, workflow: Workflow, stepId: string): Promise<{ system: string; prompt: string }>

  readSkill(skill: SkillRef): Promise<SkillText>
  createSkill(skill: SkillRef, text: SkillText): Promise<SkillView[]>
  saveSkill(skill: SkillRef, text: SkillText): Promise<SkillView[]>
  /** Asks for a folder with one skill or several, and copies them. Returns null when the person cancelled. */
  importSkill(owner: string): Promise<{ skills: SkillView[]; added: string[] } | null>
  /** Asks first. */
  removeSkill(skill: SkillRef): Promise<SkillView[]>

  /** What a workflow remembers between its runs. */
  notes(workflowId: string): Promise<Note[]>
  addNote(workflowId: string, text: string): Promise<Note[]>
  saveNote(workflowId: string, id: string, text: string): Promise<void>
  removeNote(workflowId: string, id: string): Promise<Note[]>

  /** Tests the sign-in, and only adds the connection when it works. Some open their sign-in page for that. */
  addConnection(input: NewConnection): Promise<ConnectionView[]>
  /** Tests a connection and updates its models. A new key, or a new sign-in with `again`, replaces the old one only if it works. */
  checkConnection(id: string, key?: string, again?: boolean): Promise<ConnectionView[]>
  /** Stops waiting for the sign-in page of a connection. */
  cancelConnection(): Promise<void>
  /** Asks first. */
  removeConnection(id: string): Promise<ConnectionView[]>
  saveGeneral(text: string): Promise<void>
  /** Whether the app starts with the computer. null when it cannot, because it is not installed. */
  startup(): Promise<boolean | null>
  setStartup(on: boolean): Promise<boolean | null>

  /** Reaches a service, opens its sign-in page if it has one, and only adds it when all of that works. */
  addService(input: NewService): Promise<ServiceView[]>
  /** Updates the tools of a service. With `input`, or `again` for the browser, it signs in anew first. */
  checkService(id: string, input: NewService | null, again: boolean): Promise<ServiceView[]>
  /** Stops waiting for a service or for its sign-in page. */
  cancelService(): Promise<void>
  /** Asks first. */
  removeService(id: string): Promise<ServiceView[]>
  setRules(id: string, rules: Record<string, Rule>): Promise<ServiceView[]>

  startRun(workflowId: string, answers: string[]): Promise<Run>
  stopRun(run: RunRef): Promise<void>
  /** Tries the failed or stopped step again, with another model if one is given. */
  retryRun(run: RunRef, stepId: string, pick?: ModelPick): Promise<void>
  skipStep(run: RunRef, stepId: string): Promise<void>
  /** Answers an approval, or a check that keeps finding problems. */
  answerRun(run: RunRef, stepId: string, answer: Answer): Promise<void>
  /** Answers the question of a condition with the name of one of its branches. */
  chooseBranch(run: RunRef, stepId: string, branch: string): Promise<void>
  /** Answers what a running step asked before it uses a tool. */
  decide(run: RunRef, askId: string, decision: Decision): Promise<void>
  /** Keeps something that a step wants to remember, maybe in other words. With null, it is not kept. */
  answerSuggestion(run: RunRef, id: string, text: string | null): Promise<void>
  /** The files of one step, for example "plan/plan.md" and "plan/round-1/plan.md". */
  runFiles(run: RunRef, stepId: string): Promise<string[]>
  readRunFile(run: RunRef, path: string): Promise<string | null>
  /** Removes the separate copy of the project that a run worked in. Its branch stays. Asks first. */
  removeCode(run: RunRef): Promise<void>

  /** One workflow, or everything when `id` is null. */
  exportFile(id: string | null): Promise<ExportFile>
  /** Asks where to save. Returns the path, or null when the person cancelled. */
  saveExport(id: string | null): Promise<string | null>
  /** Asks for a file and checks it. Changes nothing yet. */
  openImport(): Promise<ImportPreview | null>
  /** Adds what is in the file from `openImport`. Returns the ids of the workflows. */
  applyImport(choices: ImportChoices): Promise<string[]>

  /** Opens the folder of a run, of a workflow, of a skill, or the one with everything. With `code`, the project copy of the run. */
  openFolder(target?: Partial<RunRef> & { code?: boolean; skill?: SkillRef }): Promise<void>
}

/** The message of a request that the person cancelled. There is nothing to show for it. */
export const CANCELLED = 'Cancelled.'

/** What the app tells the page by itself. */
export interface Events {
  run: Run
  live: Live
  /** A run that found nothing to do was removed, because there is a newer one like it. */
  gone: RunRef
  schedules: Record<string, ScheduleView>
  /** The person clicked on a message of the desktop about this run. */
  show: RunRef
}

/** What the preload script puts on `window.app`. */
export interface Bridge {
  call(name: string, args: unknown[]): Promise<{ value: unknown } | { error: string }>
  on(event: string, listener: (data: unknown) => void): void
  /** Runs `work` before the window closes, so that the last edits are saved. */
  beforeClose(work: () => Promise<boolean>): void
}
