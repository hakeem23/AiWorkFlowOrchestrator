import { randomUUID } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { ProjectAccess, StepCall, ToolDef, ToolResult, Workbench } from '../engine/runner'
import { runProgram } from '../system/programs'
import { READING, inside, withReading } from './reading'
import { refused } from './workbench'

// Tools to change files and run commands in a project folder. They are for models that have no program of their own for
// that, or one that does some things without asking. Everything goes through the rules of the step first.

const EDIT = 'edit_project_file'
const WRITE = 'write_project_file'
const RUN = 'run_command'

const MAX_TEXT = 30_000
const MAX_MINUTES = 15
const SHELL = process.platform === 'win32' ? 'the Windows command prompt (cmd.exe), not PowerShell and not Bash' : 'sh on macOS'

const text = (description: string): object => ({ type: 'string', description })
const path = text('The file in the project, such as src/app.ts.')
const EDITING: ToolDef[] = [
  {
    name: EDIT,
    description: 'Replaces one piece of text in a file of the project folder. Read the file first.',
    input: {
      type: 'object',
      properties: {
        path,
        find: text('The text to replace, exactly as it is in the file. It must be there only once, so take enough lines around it.'),
        replace: text('The text that takes its place.')
      },
      required: ['path', 'find', 'replace']
    }
  },
  {
    name: WRITE,
    description: `Makes a new file in the project folder, or replaces a whole one. For small changes, use ${EDIT}.`,
    input: { type: 'object', properties: { path, content: text('Everything that the file should contain.') }, required: ['path', 'content'] }
  }
]
const RUNNING: ToolDef = {
  name: RUN,
  description:
    `Runs one command in the project folder and returns what it printed. It runs in ${SHELL}, and must fit on one line. ` +
    `Use it for a build or the tests, or to delete or move files. It is stopped after ${MAX_MINUTES} minutes, and nobody can type anything into it.`,
  input: { type: 'object', properties: { command: text('The command, such as npm test.'), reason: text('What it is for, in a few words. The person may see this.') }, required: ['command'] }
}

/** Adds the tools that a step may use in its project folder, together with those that only read. */
export function withWorking(bench: Workbench, call: Pick<StepCall, 'signal' | 'onNotice' | 'onCommand'>): Workbench {
  const { project } = bench
  if (!project) return bench
  const own = [...(project.edit ? EDITING : []), ...(project.run ? [RUNNING] : [])]
  const reading = withReading(bench, call.onNotice)
  return {
    ...reading,
    tools: [...reading.tools.slice(0, READING.length), ...own, ...reading.tools.slice(READING.length)],
    async call(name, input) {
      if (!own.some((t) => t.name === name)) return reading.call(name, input)
      const values = (input ?? {}) as Record<string, unknown>
      const missing = [EDITING, RUNNING].flat().find((t) => t.name === name)!.input as { required: string[] }
      const wrong = missing.required.find((key) => typeof values[key] !== 'string')
      if (wrong) return { text: `"${wrong}" is missing.`, failed: true }
      try {
        return await (name === RUN ? command(project, values as { command: string; reason?: unknown }, call) : change(project, name, values as Record<string, string>, call))
      } catch (error) {
        if (call.signal.aborted) throw error
        return { text: (error as Error).message, failed: true }
      }
    }
  }
}

async function change(project: ProjectAccess, tool: string, values: Record<string, string>, { onNotice }: Pick<StepCall, 'onNotice'>): Promise<ToolResult> {
  const name = await inside(project.folder, values.path!)
  if (!name || /(^|\/)\.git(\/|$)/i.test(name)) throw new Error(`Nothing was changed, because ${values.path} is not a file of the project folder.`)
  const place = join(project.folder, name)
  // Finds out what is wrong before the person is asked about it.
  const planned = await result(place, name, tool, values)
  const fields = tool === EDIT ? [{ label: 'Replace this', value: values.find! }, { label: 'With this', value: values.replace! }] : [{ label: 'New content', value: values.content! }]
  const id = randomUUID()
  const decision = await project.permit({ kind: 'edit', id, fields: [{ label: 'File', value: name }, ...fields] })
  if (!decision.allow) return refused(decision.reason)
  onNotice(`Editing ${name}`)
  // The person may have taken a while, and the folder can be another one by now.
  if ((await inside(project.folder, name)) !== name || (await result(place, name, tool, values)) !== planned) throw new Error(`${name} was changed in the meantime. Read it again.`)
  await mkdir(dirname(place), { recursive: true })
  await writeFile(place, planned)
  await project.ended(id, true)
  return { text: `${name} was saved.`, failed: false }
}

/** What the file will contain. */
async function result(place: string, name: string, tool: string, values: Record<string, string>): Promise<string> {
  const info = await stat(place).catch(() => null)
  if (info?.isDirectory()) throw new Error(`${name} is a folder.`)
  if (!info && tool === EDIT) throw new Error(`There is no file ${name} in the project folder. Use ${WRITE} to make it.`)
  const bytes = info ? await readFile(place) : Buffer.alloc(0)
  const old = bytes.toString('utf8')
  // Saving a file that is not UTF-8 would break every letter that is not English.
  if (tool === EDIT && (old.includes('\0') || !Buffer.from(old).equals(bytes))) throw new Error(`${name} is not a text file in UTF-8, so it cannot be changed here.`)
  // Models write simple line ends. A file that uses the ones of Windows keeps them.
  const windows = old.includes('\r\n') && !/(^|[^\r])\n/.test(old)
  const plain = (text: string): string => (windows ? text.replaceAll('\r\n', '\n') : text)
  const back = (text: string): string => (windows ? text.replaceAll('\n', '\r\n') : text)
  if (tool === WRITE) return (old.startsWith('\uFEFF') && !values.content!.startsWith('\uFEFF') ? '\uFEFF' : '') + back(plain(values.content!))
  const find = plain(values.find!)
  if (!find) throw new Error('Say which text to replace.')
  const [before, after, ...more] = plain(old).split(find)
  if (after === undefined) throw new Error(`This text is not in ${name}. Read the file again and copy it exactly.`)
  if (more.length) throw new Error(`This text is in ${name} ${more.length + 1} times. Take more lines around the one you mean.`)
  return back(before + plain(values.replace!) + after)
}

async function command(project: ProjectAccess, values: { command: string; reason?: unknown }, call: Pick<StepCall, 'signal' | 'onNotice' | 'onCommand'>): Promise<ToolResult> {
  const line = values.command.trim()
  if (!line) throw new Error('Say which command to run.')
  // The command prompt would only run the first line, or something else than what the person saw.
  if (/[\r\n\0]/.test(line)) throw new Error('A command must fit on one line. Use && to run several.')
  const reason = typeof values.reason === 'string' ? values.reason.trim() : ''
  const id = randomUUID()
  const decision = await project.permit({
    kind: 'run',
    id,
    // The command prompt ignores this sign, so a name can be hidden with it.
    command: line.replaceAll('^', ''),
    fields: [{ label: 'Command', value: line }, ...(reason ? [{ label: 'What for', value: reason }] : [])]
  })
  if (!decision.allow) return refused(decision.reason)
  await call.onCommand(line)
  call.onNotice(`Running ${line.slice(0, 200)}`)
  let worked = false
  try {
    const { code, out, errors } = await shell(line, project.folder, call.signal)
    worked = code === 0
    const said = [out.trim(), errors.trim()].filter(Boolean).join('\n\n')
    return { text: `${worked ? '' : `It ended with the error code ${code}.\n\n`}${short(said) || '(It printed nothing.)'}`, failed: !worked }
  } catch (error) {
    if ((error as Error).name === 'TimeoutError' && !call.signal.aborted) throw new Error(`The command was stopped, because it was not done after ${MAX_MINUTES} minutes.`)
    throw error
  } finally {
    await project.ended(id, worked)
  }
}

function shell(line: string, cwd: string, signal: AbortSignal): ReturnType<typeof runProgram> {
  const options = { cwd, env: withoutKeys(), signal, minutes: MAX_MINUTES, keep: 1024 * 1024 }
  if (process.platform !== 'win32') return runProgram('sh', ['-c', line], options)
  // The first part makes programs print letters of every language in a way that this app can read.
  return runProgram(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', `"chcp 65001>nul & ${line}"`], { ...options, asWritten: true })
}

/** A command that a model wrote does not get to see any keys. */
export const withoutKeys = (): NodeJS.ProcessEnv =>
  Object.fromEntries(Object.entries(process.env).filter(([name]) => !/key|token|secret|passw|credential/i.test(name)))

/** The beginning says what ran, and the end how it went. */
const short = (text: string): string =>
  text.length <= MAX_TEXT ? text : `${text.slice(0, MAX_TEXT / 3)}\n\n(${text.length - MAX_TEXT} characters are left out here.)\n\n${text.slice(-(MAX_TEXT / 3) * 2)}`
