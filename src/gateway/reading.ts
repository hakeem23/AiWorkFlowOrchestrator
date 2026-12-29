import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, matchesGlob, relative, resolve, sep } from 'node:path'
import type { ToolDef, Workbench } from '../engine/runner'
import { runProgram, type Ended } from '../system/programs'

// Tools to look around in a project folder. They are for models whose own program would do that with commands, because nobody
// can tell for sure whether a command only reads. These can do nothing else, and never leave the folder.

const LIST = 'list_project_files'
const READ = 'read_project_file'
const SEARCH = 'search_project_files'
export const READING = [LIST, READ, SEARCH]

/** About as much as Codex passes on of one answer. */
const MAX_TEXT = 30_000
const MAX_FILES = 20_000
const MAX_BYTES = 20 * 1024 * 1024
const MAX_LINE = 300
/** Folders with things that are installed or built. Git leaves them out by itself where it is used. */
const BUILT = ['.git', 'node_modules', '.venv', '__pycache__']

const WHERE =
  'A file or folder in the project, such as src/pages, or a pattern, such as src/**/*.ts. Leave it out for the whole project.'
const text = (description: string): object => ({ type: 'string', description })
const TOOLS: ToolDef[] = [
  {
    name: LIST,
    description: 'Lists the files of the project folder, one path per line. Files that Git ignores are left out.',
    input: { type: 'object', properties: { path: text(WHERE) } }
  },
  {
    name: READ,
    description: 'Reads a text file of the project folder. A long file comes in parts.',
    input: {
      type: 'object',
      properties: { path: text('The file, such as src/app.ts.'), from: { type: 'integer', description: 'The first line to read. The file starts at 1.' } },
      required: ['path']
    }
  },
  {
    name: SEARCH,
    description: 'Searches in the files of the project folder. Each result is "path:line:text". Files that Git ignores are left out.',
    input: {
      type: 'object',
      properties: { find: text('A regular expression. Start it with (?i) to ignore upper and lower case.'), path: text(WHERE) },
      required: ['find']
    }
  }
]

/** Adds the tools above to those of a step that works in a project folder. */
export function withReading(bench: Workbench, notice: (text: string) => void): Workbench {
  const folder = bench.project?.folder
  if (!folder) return bench
  return {
    ...bench,
    tools: [...TOOLS, ...bench.tools],
    async call(name, input) {
      if (!READING.includes(name)) return bench.call(name, input)
      const { path = '', from = 1, find = '' } = (input ?? {}) as { path?: unknown; from?: unknown; find?: unknown }
      try {
        const answer = await use(name, folder, { path: String(path), from: Math.max(1, Math.floor(Number(from)) || 1), find: String(find) }, notice)
        return { text: answer, failed: false }
      } catch (error) {
        return { text: (error as Error).message, failed: true }
      }
    }
  }
}

async function use(name: string, folder: string, { path, from, find }: { path: string; from: number; find: string }, notice: (text: string) => void): Promise<string> {
  if (name === READ) {
    notice(`Reading ${path}`)
    return part(await textIn(folder, path), path, from)
  }
  notice(name === LIST ? 'Looking at the files of the project' : `Searching for ${find.slice(0, 200)}`)
  const place = await target(folder, path)
  return name === LIST ? listed(folder, place) : searched(folder, place, find)
}

/** The path as seen from the folder, or null when it is outside. A link can lead outside, too. On a Mac, "\" is a normal letter of a name. */
export async function inside(folder: string, path: string): Promise<string | null> {
  const root = await realpath(folder)
  let known = resolve(root, path)
  let rest = ''
  for (;;) {
    const real = await realpath(known).catch(() => null)
    if (real) {
      const short = relative(root, join(real, rest))
      return short === '..' || short.startsWith(`..${sep}`) || isAbsolute(short) ? null : short.replaceAll(sep, '/')
    }
    // It does not exist yet, so the folder above it counts.
    if (dirname(known) === known) return null
    rest = join(basename(known), rest)
    known = dirname(known)
  }
}

async function textIn(folder: string, path: string): Promise<string> {
  const name = await inside(folder, path)
  if (name === null) throw new Error(`${path} is outside of the project folder.`)
  const place = join(folder, name)
  const info = await stat(place).catch(() => null)
  if (!info) throw new Error(`There is no file ${path} in the project folder.`)
  if (info.isDirectory()) throw new Error(`${path} is a folder. Use ${LIST} to see what is in it.`)
  if (info.size > MAX_BYTES) throw new Error(`${path} is too big to read.`)
  const text = await readFile(place, 'utf8')
  if (text.includes('\0')) throw new Error(`${path} is not a text file.`)
  return text.replace(/^\uFEFF/, '')
}

/** As many whole lines as fit into one answer. */
function part(text: string, path: string, from: number): string {
  if (!text) return '(This file is empty.)'
  const lines = text.split('\n')
  if (from > lines.length) throw new Error(`${path} only has ${lines.length} lines.`)
  const rest = lines.slice(from - 1).join('\n')
  if (rest.length <= MAX_TEXT) return rest
  const end = rest.lastIndexOf('\n', MAX_TEXT)
  // One line can be longer than the limit, for example in a file that a program wrote.
  if (end <= 0) return `${rest.slice(0, MAX_TEXT)}\n\n(Line ${from} is too long to show the rest of it.)`
  const shown = rest.slice(0, end)
  const last = from + shown.split('\n').length - 1
  return `${shown}\n\n(These are the lines ${from} to ${last} of ${lines.length}. Read on with "from": ${last + 1}.)`
}

/** What to look at: something that is there, or a pattern. Git takes both, but has to know which one it is. */
interface Target {
  path: string
  pattern: boolean
}

async function target(folder: string, path: string): Promise<Target> {
  const wanted = path.trim().replaceAll('\\', '/').replace(/^\.\/|\/+$/g, '')
  if (!wanted || wanted === '.') return { path: '', pattern: false }
  const name = await inside(folder, wanted)
  if (name === null) throw new Error(`${path} is outside of the project folder.`)
  if (await stat(join(folder, name)).catch(() => null)) return { path: name, pattern: false }
  if (!/[*?]/.test(wanted) || wanted.split('/').includes('..') || isAbsolute(wanted)) throw new Error(`There is no ${path} in the project folder.`)
  // "*.ts" means everywhere, as it does in most tools.
  return { path: wanted.includes('/') ? wanted : `**/${wanted}`, pattern: true }
}

const forGit = ({ path, pattern }: Target): string[] => ['--', path ? `:(${pattern ? 'glob' : 'literal'})${path}` : '.']

const git = (folder: string, args: string[]): Promise<Ended> => runProgram('git', ['-c', 'core.quotepath=off', ...args], { cwd: folder, minutes: 1 })

const underGit = async (folder: string): Promise<boolean> => (await git(folder, ['rev-parse', '--is-inside-work-tree'])).out.trim() === 'true'

async function listed(folder: string, place: Target): Promise<string> {
  // Without Git, a folder can still be read.
  const known = await underGit(folder).catch(() => false)
  const files = known ? await listedByGit(folder, place) : await walk(folder, place)
  if (!files.length) return '(There are no files.)'
  return short(files.sort(), 'files')
}

async function listedByGit(folder: string, place: Target): Promise<string[]> {
  const list = async (...which: string[]): Promise<string[]> => (await git(folder, ['ls-files', '-z', ...which, ...forGit(place)])).out.split('\0').filter(Boolean)
  const gone = new Set(await list('--deleted'))
  const files = new Set(await list('--cached', '--others', '--exclude-standard'))
  return staying(folder, [...files].filter((file) => !gone.has(file)), (file) => file)
}

/** Git follows some kinds of links out of the folder. What it found there is left out. */
async function staying<T>(folder: string, found: T[], fileOf: (one: T) => string): Promise<T[]> {
  const dirs = new Map<string, boolean>()
  for (const dir of new Set(found.map((one) => dirname(fileOf(one))))) dirs.set(dir, (await inside(folder, dir)) !== null)
  return found.filter((one) => dirs.get(dirname(fileOf(one))))
}

async function walk(folder: string, { path, pattern }: Target): Promise<string[]> {
  const found: string[] = []
  if (path && !pattern && (await stat(join(folder, path))).isFile()) return [path]
  const open = [pattern ? '' : path]
  for (const dir of open) {
    for (const entry of await readdir(join(folder, dir), { withFileTypes: true }).catch(() => [])) {
      const name = dir ? `${dir}/${entry.name}` : entry.name
      if (entry.isDirectory() && !BUILT.includes(entry.name)) open.push(name)
      if (entry.isFile() && (!pattern || matchesGlob(name, path))) found.push(name)
    }
    if (found.length >= MAX_FILES) break
  }
  return found
}

async function searched(folder: string, place: Target, find: string): Promise<string> {
  if (!find) throw new Error('Say what to find.')
  const known = await underGit(folder).catch(() => {
    throw new Error(`Searching needs Git, which is not installed on this computer. Use ${LIST} and ${READ}.`)
  })
  // Git runs on its own, so an expression that takes forever cannot stop this app.
  const scope = known ? '--untracked' : '--no-index'
  const skipped = known || place.path.split('/').some((name) => BUILT.includes(name)) ? [] : BUILT.map((name) => `:(exclude,glob)**/${name}/**`)
  const { code, out, errors } = await git(folder, ['grep', scope, '-z', '-n', '-I', '-P', '--no-color', '--max-count=100', '-e', find, ...forGit(place), ...skipped])
  if (code > 1) throw new Error(errors.trim().slice(0, 600) || 'The search did not work.')
  // Each one is the file, the number of the line, and the line, with a zero in between.
  const results = await staying(folder, out.split('\n').filter(Boolean).map((line) => line.split('\0')), ([file]) => file!)
  const lines = results.map((parts) => parts.join(':')).map((line) => (line.length > MAX_LINE ? `${line.slice(0, MAX_LINE)}…` : line))
  return lines.length ? short(lines, 'results') : '(Nothing was found.)'
}

/** Leaves out the end of a list that is too long for one answer. */
function short(lines: string[], what: string): string {
  let size = 0
  const fits = lines.findIndex((line) => (size += line.length + 1) > MAX_TEXT)
  if (fits < 0) return lines.join('\n')
  return `${lines.slice(0, fits).join('\n')}\n\n(${lines.length - fits} more ${what}. Use "path" to look at one part of the project.)`
}
