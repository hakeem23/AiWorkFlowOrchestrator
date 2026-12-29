import { mkdir, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { Note } from '../shared/memory'
import { Id } from '../shared/workflow'
import { read, saveIfChanged } from './files'

const two = (n: number): string => String(n).padStart(2, '0')

/** What a workflow remembers between its runs. Each note is a Markdown file of its own: workflows/<id>/memory/2026-12-28-1.md. */
export class MemoryStore {
  constructor(private readonly root: string) {}

  private dir(workflowId: string): string {
    return join(this.root, Id.parse(workflowId), 'memory')
  }

  path(workflowId: string, id: string): string {
    return join(this.dir(workflowId), `${Id.parse(id)}.md`)
  }

  /** Oldest first. */
  async list(workflowId: string): Promise<Note[]> {
    const names = (await readdir(this.dir(workflowId)).catch(() => [])).filter((name) => name.endsWith('.md'))
    const ids = names.map((name) => name.slice(0, -3)).filter((id) => Id.safeParse(id).success)
    const byNumber = new Intl.Collator('en', { numeric: true }).compare
    const notes = await Promise.all(ids.sort(byNumber).map(async (id) => ({ id, text: ((await read(this.path(workflowId, id))) ?? '').trim() })))
    return notes.filter((n) => n.text)
  }

  async add(workflowId: string, text: string): Promise<void> {
    const clean = text.trim()
    if (!clean) throw new Error('Write what to remember.')
    const today = new Date()
    const day = `${today.getFullYear()}-${two(today.getMonth() + 1)}-${two(today.getDate())}`
    await mkdir(this.dir(workflowId), { recursive: true })
    for (let n = 1; ; n++) {
      try {
        // Never writes over another note, not even one that was added at the same moment.
        return await writeFile(this.path(workflowId, `${day}-${n}`), clean + '\n', { encoding: 'utf8', flag: 'wx' })
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      }
    }
  }

  async save(workflowId: string, id: string, text: string): Promise<void> {
    if (!text.trim()) throw new Error('A note cannot be empty. Remove it instead.')
    await saveIfChanged(this.path(workflowId, id), text.trim() + '\n')
  }
}
