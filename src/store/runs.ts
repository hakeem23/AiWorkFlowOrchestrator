import { appendFile, cp, mkdir, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { Id, unique } from '../shared/workflow'
import { Run, Snapshot } from '../shared/run'
import { json, read, readJson, save } from './files'

type RunRef = Pick<Run, 'workflowId' | 'id'>

const two = (n: number): string => String(n).padStart(2, '0')

/** For example 2026-12-28-093000, in local time. */
const stamp = (d: Date): string =>
  `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}-${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`

/** One folder per run, inside its workflow: runs/<time>/{run.json, workflow.json, events.jsonl, <step>/...}. */
export class RunStore {
  private readonly lines = new Map<string, Promise<void>>()
  private last: Promise<unknown> = Promise.resolve()

  constructor(readonly root: string) {}

  dir(run: RunRef): string {
    return join(this.root, Id.parse(run.workflowId), 'runs', Id.parse(run.id))
  }

  async create(run: Omit<Run, 'id'>, snapshot: Snapshot): Promise<Run> {
    const folder = join(this.root, Id.parse(run.workflowId), 'runs')
    await mkdir(folder, { recursive: true })
    const created: Run = { ...run, id: await this.claim(folder, stamp(new Date(run.startedAt))) }
    await this.saveSnapshot(created, snapshot)
    await this.save(created)
    return created
  }

  /** Makes a new folder, and picks the next name if another run took this one a moment ago. */
  private async claim(folder: string, name: string): Promise<string> {
    const id = unique(name, await readdir(folder), '-')
    try {
      await mkdir(join(folder, id))
      return id
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return this.claim(folder, name)
      throw error
    }
  }

  /** Saves one after the other, because several tools of a step can report something at the same time. */
  save(run: Run): Promise<void> {
    const text = json(run)
    const next = this.last.then(() => save(join(this.dir(run), 'run.json'), text))
    this.last = next.catch(() => {})
    return next
  }

  load(run: RunRef): Promise<Run | null> {
    return readJson(join(this.dir(run), 'run.json'), Run)
  }

  saveSnapshot(run: RunRef, snapshot: Snapshot): Promise<void> {
    return save(join(this.dir(run), 'workflow.json'), json(snapshot))
  }

  async snapshot(run: RunRef): Promise<Snapshot> {
    const snapshot = await readJson(join(this.dir(run), 'workflow.json'), Snapshot)
    if (!snapshot) throw new Error('The copy of the workflow for this run is missing.')
    return snapshot
  }

  /** `path` always comes from the run's own steps, for example analyze/analysis.md. */
  write(run: RunRef, path: string, text: string): Promise<void> {
    return save(join(this.dir(run), path), text)
  }

  read(run: RunRef, path: string): Promise<string | null> {
    return read(join(this.dir(run), path))
  }

  /** Copies the files of a step to round-1, round-2 and so on, before the step runs again. */
  async archive(run: RunRef, stepId: string, round: number): Promise<void> {
    const dir = join(this.dir(run), Id.parse(stepId))
    for (const name of await this.files(dir)) await cp(join(dir, name), join(dir, `round-${round}`, name))
  }

  /** Removes the files of a step after they were copied, so that nothing old can be taken for new. */
  async clear(run: RunRef, stepId: string): Promise<void> {
    const dir = join(this.dir(run), Id.parse(stepId))
    for (const name of await this.files(dir)) await rm(join(dir, name), { force: true, maxRetries: 5 })
  }

  /** All files of a step, newest round first, for example "plan/plan.md" and "plan/round-1/plan.md". */
  async stepFiles(run: RunRef, stepId: string): Promise<string[]> {
    const dir = join(this.dir(run), Id.parse(stepId))
    const rounds = (await readdir(dir).catch(() => [])).filter((name) => /^round-\d+$/.test(name))
    rounds.sort((a, b) => Number(b.slice(6)) - Number(a.slice(6)))
    const lists = await Promise.all(['', ...rounds].map(async (r) => (await this.files(join(dir, r))).sort().map((f) => (r ? `${stepId}/${r}/${f}` : `${stepId}/${f}`))))
    // Files that are being written right now have a name of their own.
    return lists.flat().filter((path) => !path.endsWith('.tmp'))
  }

  private async files(dir: string): Promise<string[]> {
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => [])
    return entries.filter((e) => e.isFile()).map((e) => e.name)
  }

  async log(run: RunRef, event: string, details: Record<string, unknown> = {}): Promise<void> {
    const line = JSON.stringify({ at: new Date().toISOString(), event, ...details })
    // The log is only there to read. Another program holding the file open must not stop the run.
    const file = join(this.dir(run), 'events.jsonl')
    // One line after the other. Branches write in the same moment, and a later line could be faster.
    const written = (this.lines.get(file) ?? Promise.resolve()).then(() => appendFile(file, line + '\n', 'utf8').catch(() => {}))
    this.lines.set(file, written)
    await written
    if (this.lines.get(file) === written) this.lines.delete(file)
  }

  /** Deletes a run for good. Only for runs that did nothing. */
  async remove(run: RunRef): Promise<void> {
    await rm(this.dir(run), { recursive: true, force: true, maxRetries: 5 })
  }

  /** All runs, or those of one workflow, newest first. A run whose file cannot be read is left out. */
  async list(only?: string): Promise<Run[]> {
    const names = (path: string): Promise<string[]> => readdir(path).catch(() => [])
    const found = await Promise.all(
      (only ? [only] : await names(this.root)).map(async (workflowId) => {
        if (!Id.safeParse(workflowId).success) return []
        const ids = await names(join(this.root, workflowId, 'runs'))
        return Promise.all(ids.filter((id) => Id.safeParse(id).success).map((id) => this.load({ workflowId, id }).catch(() => null)))
      })
    )
    return found
      .flat()
      .filter((run) => run !== null)
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
  }
}
