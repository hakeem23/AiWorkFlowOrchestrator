import { copyFile, mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { Document, isMap, parseDocument } from 'yaml'
import { sameName, skillNameProblem, type SkillCopy, type SkillText, type SkillView } from '../shared/skill'
import { Id, RESERVED, slug, unique } from '../shared/workflow'
import { read, save } from './files'

export type SkillRef = Pick<SkillView, 'name' | 'owner'>
/** The files of a skill in an export. Files that are not text are kept as Base64. */
export type SkillFiles = Record<string, string | { base64: string }>

const MAIN = 'SKILL.md'
const MAX_MAIN = 200_000
const MAX_FILES = 200
const MAX_BYTES = 5_000_000
/** The biggest other file that a model can open. */
const MAX_TEXT = 200_000
/** Folders that only belong to the tools of whoever made the skill. */
const LEFT_OUT = ['.git', 'node_modules']
const PROGRAM = /(^|\/)scripts\/|\.(py|[cm]?[jt]s|sh|bash|zsh|ps1|psm1|bat|cmd|exe|dll|msi|com|scr|vbs|rb|pl|php|jar)$/i

export const isProgram = (path: string): boolean => PROGRAM.test(path)

/** Whether a path inside a skill is safe to write, for example "references/tone.md". Nothing may lead out of the folder. */
export const isSafePath = (path: string): boolean =>
  path.length <= 200 && path.split('/').every((part) => part !== '' && !/[<>:"\\|?*\u0000-\u001f]|^ |[. ]$/.test(part) && !RESERVED.test(part.split('.')[0]!))

/** Skills are folders: skills/<name>/ for all workflows, and workflows/<id>/skills/<name>/ for only one. */
export class SkillStore {
  constructor(private readonly dataDir: string) {}

  private root(owner: string): string {
    return owner ? join(this.dataDir, 'workflows', Id.parse(owner), 'skills') : join(this.dataDir, 'skills')
  }

  dir({ name, owner }: SkillRef): string {
    if (!isSafePath(name) || name.includes('/')) throw new Error('This is not the name of a skill.')
    return join(this.root(owner), name)
  }

  /** The shared skills first, then the ones that belong to a workflow. */
  async list(): Promise<SkillView[]> {
    const owners = (await folders(join(this.dataDir, 'workflows'))).filter((id) => Id.safeParse(id).success)
    const lists = await Promise.all(
      ['', ...owners].map(async (owner) => {
        const names = (await folders(this.root(owner))).filter((name) => isSafePath(name))
        return Promise.all(names.sort((a, b) => a.localeCompare(b)).map((name) => this.look({ name, owner })))
      })
    )
    return lists.flat()
  }

  private async look(ref: SkillRef): Promise<SkillView> {
    try {
      const dir = this.dir(ref)
      const text = await read(join(dir, MAIN))
      const files = (await filesIn(dir)).map((f) => f.path).filter((path) => path !== MAIN)
      const { description, problem } = text === null ? { description: '', problem: `Its folder has no ${MAIN} file.` } : readSkill(text)
      return { ...ref, description, files, scripts: files.some(isProgram), problem }
    } catch (error) {
      return { ...ref, description: '', files: [], scripts: false, problem: (error as Error).message }
    }
  }

  async read(ref: SkillRef): Promise<SkillText> {
    const { description, text } = readSkill((await read(join(this.dir(ref), MAIN))) ?? '')
    return { description, text }
  }

  async create(ref: SkillRef, { description, text }: SkillText): Promise<void> {
    const problem = skillNameProblem(ref.name)
    if (problem) throw new Error(problem)
    if (await this.taken(ref)) throw new Error('You already have a skill with this name.')
    await save(join(this.dir(ref), MAIN), written(null, ref.name, checked({ description, text })))
  }

  /** Changes the text of a skill. Whatever else its author wrote in the header stays. */
  async save(ref: SkillRef, change: SkillText): Promise<void> {
    const path = join(this.dir(ref), MAIN)
    if (!(await stat(this.dir(ref)).catch(() => null))) throw new Error('This skill is not in its folder any more.')
    await save(path, written(await read(path), ref.name, checked(change)))
  }

  private async taken({ name, owner }: SkillRef): Promise<boolean> {
    return (await folders(this.root(owner))).some((other) => sameName(other, name))
  }

  /** Copies a skill from a folder, or all skills in a folder that has several. Returns their names. */
  async addFolder(folder: string, owner: string): Promise<string[]> {
    const inside = await folders(folder)
    const has = async (dir: string): Promise<boolean> => !!(await stat(join(dir, MAIN)).catch(() => null))?.isFile()
    const found = (await has(folder)) ? [folder] : []
    if (!found.length) for (const name of inside) if (await has(join(folder, name))) found.push(join(folder, name))
    if (!found.length) throw new Error(`There is no ${MAIN} file in this folder.`)
    // Checks all of them first, so that it adds either everything or nothing.
    const all = await Promise.all(found.map(async (dir) => ({ dir, files: await filesIn(dir) })))
    for (const { dir, files } of all) {
      const { problem } = readSkill((await read(join(dir, MAIN))) ?? '')
      if (problem) throw new Error(`${basename(dir)}: ${problem}`)
      const bad = files.find((f) => !isSafePath(f.path))
      if (bad) throw new Error(`${basename(dir)} has a file with a name that Windows does not allow: ${bad.path}`)
    }
    const names: string[] = []
    for (const { dir, files } of all) {
      const name = await this.freeName(slug(basename(dir), 'skill'), owner)
      await this.fill({ name, owner }, async (to) => {
        for (const { path } of files) {
          await mkdir(dirname(join(to, path)), { recursive: true })
          await copyFile(join(dir, path), join(to, path))
        }
      })
      names.push(name)
    }
    return names
  }

  /** Adds a skill from an export. Nobody has checked those files before, so every path is checked here. */
  async addFiles(ref: SkillRef, files: SkillFiles): Promise<void> {
    if (await this.taken(ref)) throw new Error(`You already have a skill called ${ref.name}.`)
    await this.fill(ref, async (to) => {
      for (const [path, content] of Object.entries(files)) {
        if (!isSafePath(path)) throw new Error(`The skill ${ref.name} has a file with an unsafe name.`)
        await mkdir(dirname(join(to, path)), { recursive: true })
        await writeFile(join(to, path), typeof content === 'string' ? content : Buffer.from(content.base64, 'base64'))
      }
    })
  }

  async freeName(name: string, owner: string): Promise<string> {
    return unique(name, await folders(this.root(owner)), '-')
  }

  /** Makes the folder of a new skill. If that fails halfway, nothing stays behind. */
  private async fill(ref: SkillRef, work: (dir: string) => Promise<void>): Promise<void> {
    const dir = this.dir(ref)
    await mkdir(this.root(ref.owner), { recursive: true })
    await mkdir(dir)
    try {
      await work(dir)
    } catch (error) {
      await rm(dir, { recursive: true, force: true })
      throw error
    }
  }

  /** Everything in a skill, for an export. */
  async files(ref: SkillRef): Promise<SkillFiles> {
    const dir = this.dir(ref)
    const all = await Promise.all(
      (await filesIn(dir)).map(async ({ path }) => {
        const data = await readFile(join(dir, path))
        return [path, textOf(data) ?? { base64: data.toString('base64') }] as const
      })
    )
    return Object.fromEntries(all.sort(([a], [b]) => Number(b === MAIN) - Number(a === MAIN) || a.localeCompare(b)))
  }

  /** What a run needs of a skill. Pictures and other files that no model can read as text are left out. */
  async copy(ref: SkillRef): Promise<SkillCopy> {
    const files = Object.entries(await this.files(ref)).filter(
      (file): file is [string, string] => file[0] !== MAIN && typeof file[1] === 'string' && file[1].length <= MAX_TEXT
    )
    return { name: ref.name, ...(await this.read(ref)), files: Object.fromEntries(files) }
  }
}

/** Takes a SKILL.md file apart. Many tools write these files in their own way, so it only insists on what the app needs. */
export function readSkill(text: string): SkillText & { problem: string } {
  const { header, body } = split(text)
  const none = { description: '', text: body }
  if (text.length > MAX_MAIN) return { ...none, problem: `Its ${MAIN} is too long.` }
  if (header === null) return { ...none, problem: `Its ${MAIN} does not start with a header that has a description.` }
  const known = headerOf(header)
  if (!known) return { ...none, problem: `The header of its ${MAIN} is not valid YAML.` }
  const description = known.get('description')
  if (typeof description !== 'string' || !description.trim()) return { ...none, problem: `The header of its ${MAIN} has no description.` }
  return { description: description.replace(/\s+/g, ' ').trim(), text: body, problem: '' }
}

function split(text: string): { header: string | null; body: string } {
  const found = /^---[ \t]*\r?\n(?:([\s\S]*?)\r?\n)?---[ \t]*(?:\r?\n([\s\S]*))?$/.exec(text)
  return found ? { header: found[1] ?? '', body: (found[2] ?? '').trim() } : { header: null, body: text.trim() }
}

/** The values above the text. Returns null when even a second look does not help. */
function headerOf(header: string): Document | null {
  // The most common mistake is a sentence with a colon that has no quotes around it.
  const quoted = header.replace(/^([\w-]+):[ \t]+([^\s"'|>[{&*!#].*:.*)$/gm, (_, name: string, value: string) => `${name}: ${JSON.stringify(value.trim())}`)
  for (const text of [header, quoted]) {
    const found = parseDocument(text)
    if (!found.errors.length && isMap(found.contents)) return found
  }
  return null
}

function written(before: string | null, name: string, { description, text }: SkillText): string {
  const header = before === null ? null : split(before).header
  const known = (header !== null && headerOf(header)) || new Document({ name })
  known.set('description', description)
  return `---\n${known.toString({ lineWidth: 0 })}---\n\n${text}\n`
}

function checked({ description, text }: SkillText): SkillText {
  const next = { description: description.replace(/\s+/g, ' ').trim(), text: text.replaceAll('\r\n', '\n').trim() }
  if (!next.description) throw new Error('Say what the skill is for. Models read this to decide when they use it.')
  if (next.description.length > 1024) throw new Error('Use a shorter description, with at most 1024 characters.')
  if (!next.text) throw new Error('Write what the model should know or do.')
  if (next.text.length > MAX_MAIN - 5000) throw new Error('This text is too long for a skill.')
  return next
}

/** Returns null for files that are not text. */
function textOf(data: Buffer): string | null {
  if (data.includes(0)) return null
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data)
  } catch {
    return null
  }
}

const folders = async (path: string): Promise<string[]> =>
  (await readdir(path, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory()).map((e) => e.name)

/** All files in a folder and its folders. Links are left out, because they could lead anywhere. */
async function filesIn(dir: string): Promise<{ path: string }[]> {
  const found: { path: string }[] = []
  let bytes = 0
  const walk = async (inside: string): Promise<void> => {
    for (const entry of await readdir(join(dir, inside), { withFileTypes: true })) {
      const path = inside ? `${inside}/${entry.name}` : entry.name
      if (entry.isDirectory()) {
        if (!LEFT_OUT.includes(entry.name)) await walk(path)
      } else if (entry.isFile() && !entry.name.endsWith('.tmp')) {
        bytes += (await stat(join(dir, path))).size
        found.push({ path })
        if (found.length > MAX_FILES || bytes > MAX_BYTES) throw new Error(`This folder is too big for a skill. It can have ${MAX_FILES} files and ${MAX_BYTES / 1_000_000} MB.`)
      }
    }
  }
  await walk('')
  return found.sort((a, b) => a.path.localeCompare(b.path))
}
