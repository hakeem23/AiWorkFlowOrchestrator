import { mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { z } from 'zod'
import { links } from '../shared/flow'
import { AiStep, ApprovalStep, ConditionStep, Id, ParallelStep, Workflow, isAi, slug, unique, type Step, type StoredWorkflow } from '../shared/workflow'
import { json, read, readJson, saveIfChanged } from './files'

/** The shape of workflow.json. The long texts are kept next to it, each in its own Markdown file. */
const Stored = z.object({
  version: z.literal(1),
  name: z.string(),
  folder: z.string().optional(),
  skills: z.array(z.string()).optional(),
  memory: z.boolean().optional(),
  start: z.unknown(),
  steps: z.array(z.discriminatedUnion('type', [AiStep.omit({ instructions: true }), ApprovalStep, ParallelStep, ConditionStep]))
})

/** One folder per workflow: workflow.json, project.md, and steps/<step>.md. */
export class WorkflowStore {
  private last: Promise<unknown> = Promise.resolve()

  constructor(readonly root: string) {}

  dir(id: string): string {
    return join(this.root, Id.parse(id))
  }

  async list(): Promise<{ workflows: StoredWorkflow[]; broken: string[] }> {
    await mkdir(this.root, { recursive: true })
    const workflows: StoredWorkflow[] = []
    const broken: string[] = []
    for (const entry of await readdir(this.root, { withFileTypes: true })) {
      if (!entry.isDirectory() || !Id.safeParse(entry.name).success) continue
      try {
        const workflow = await this.load(entry.name)
        if (workflow) workflows.push(workflow)
      } catch (error) {
        broken.push((error as Error).message)
      }
    }
    return { workflows: workflows.sort((a, b) => a.name.localeCompare(b.name)), broken }
  }

  async load(id: string): Promise<StoredWorkflow | null> {
    const dir = this.dir(id)
    const stored = await readJson(join(dir, 'workflow.json'), Stored)
    if (!stored) return null
    const workflow = Workflow.parse({
      name: stored.name,
      folder: stored.folder,
      skills: stored.skills,
      memory: stored.memory,
      start: stored.start,
      instructions: (await read(join(dir, 'project.md'))) ?? '',
      steps: await Promise.all(
        stored.steps.map(async (s) =>
          s.type === 'ai' ? { ...s, instructions: (await read(join(dir, 'steps', `${s.id}.md`))) ?? '' } : s
        )
      )
    })
    return { id, ...workflow }
  }

  /** Makes a new folder. If the name is taken, the folder gets a number. */
  async create(workflow: Workflow): Promise<StoredWorkflow> {
    return this.inOrder(async () => {
      await mkdir(this.root, { recursive: true })
      const id = unique(slug(workflow.name, 'workflow'), await readdir(this.root), '-')
      await mkdir(this.dir(id))
      await this.write(id, workflow)
      return { id, ...workflow }
    })
  }

  save(id: string, workflow: Workflow): Promise<void> {
    return this.inOrder(() => this.write(id, Workflow.parse(workflow)))
  }

  private async write(id: string, workflow: Workflow): Promise<void> {
    const dir = this.dir(id)
    const before = await readJson(join(dir, 'workflow.json'), Stored).catch(() => null)
    const written = workflow.steps.filter(isAi)
    for (const step of written) await saveIfChanged(join(dir, 'steps', `${step.id}.md`), step.instructions)
    await saveIfChanged(join(dir, 'project.md'), workflow.instructions)
    await saveIfChanged(
      join(dir, 'workflow.json'),
      json({
        version: 1,
        name: workflow.name,
        ...(workflow.folder ? { folder: workflow.folder } : {}),
        ...(workflow.skills.length ? { skills: workflow.skills } : {}),
        ...(workflow.memory ? { memory: true } : {}),
        start: workflow.start,
        steps: workflow.steps.map((step) => {
          if (!isAi(step)) return tidyPlace(step)
          const { instructions: _, onFail, skills, asks, mayEnd, ...rest } = tidyPlace(step)
          const extras = { ...(skills.length ? { skills } : {}), ...(asks ? { asks } : {}), ...(mayEnd ? { mayEnd } : {}), ...(onFail ? { onFail } : {}) }
          return { ...rest, ...extras, prompt: `steps/${step.id}.md` }
        }),
        links: links(workflow.steps)
      })
    )
    // Only files the app wrote for steps that are gone. Anything else in the folder belongs to the person.
    for (const step of before?.steps ?? []) {
      if (!written.some((s) => s.id === step.id)) await rm(join(dir, 'steps', `${step.id}.md`), { force: true })
    }
  }

  /** Saves run one at a time, so a slow one can never overwrite a newer one. */
  private inOrder<T>(work: () => Promise<T>): Promise<T> {
    const next = this.last.then(work, work)
    this.last = next.catch(() => {})
    return next
  }
}

/** Only steps inside a branch say where they are. */
export const tidyPlace = <T extends Step>(step: T): T => ({ ...step, in: step.in ?? undefined })
