import { existsSync } from 'node:fs'
import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import type { PromptFile } from '../engine/prompt'
import { StepError, type Hooks, type ProjectAccess } from '../engine/runner'
import type { FolderInfo } from '../shared/api'
import type { ProjectCopy, Run } from '../shared/run'
import { PROJECT_EDIT, PROJECT_READ, PROJECT_RUN } from '../shared/tool'
import { CHANGES, changesProject, type AiStep, type Workflow } from '../shared/workflow'
import { read } from '../store/files'
import { runProgram, type Ended } from '../system/programs'

// Steps never change the person's own project folder. Git makes a second folder with its own branch for each run.
// The app only adds to it. It never resets, cleans or deletes anything that is not committed.

const MAX_DIFF = 300_000
/** Files with rules for AI models that a project may have. */
const RULES = ['AGENTS.md', 'CLAUDE.md', '.claude/CLAUDE.md']
const MAX_RULES = 60_000

/** The project folder as one step sees it. */
export interface ProjectDesk {
  access: ProjectAccess
  files: PromptFile[]
  finish(): Promise<{ name: string; text: string }[]>
}

/**
 * Commands that send something to the outside. The person sees each of them first, even when commands are allowed.
 * This catches what a model does openly. It cannot catch a script that does the same inside.
 */
export const SENDING = [
  'git push', 'gh', 'glab',
  'npm publish', 'pnpm publish', 'yarn publish', 'dotnet nuget push', 'cargo publish', 'twine upload', 'docker push',
  'curl', 'wget', 'ssh', 'scp', 'sftp', 'rsync', 'osascript', 'Invoke-WebRequest', 'Invoke-RestMethod', 'iwr', 'irm'
]
const sends = new RegExp(`(^|[\\s;&|("'\`/\\\\])(${SENDING.map((c) => c.replace(' ', '(\\s+-\\S+(\\s+[^-\\s]\\S*)?)*\\s+')).join('|')})(\\.exe)?(?=$|[\\s;&|)"'\`])`, 'i')
export const isSending = (command: string): boolean => sends.test(command)

/** Opens the project folder for a step. If any step of the run changes files, all of them work in the same separate copy. */
export async function openProject(
  codeDir: string,
  { run, workflow, step, hooks }: { run: Run; workflow: Workflow; step: AiStep; hooks: Hooks }
): Promise<ProjectDesk> {
  if (!workflow.folder) throw new StepError('This workflow has no project folder yet. Pick one under Start, then run it again.')
  let folder = workflow.folder
  if (workflow.steps.some(changesProject)) {
    if (!run.project) {
      hooks.notice('Making a separate copy of the project')
      run.project = await makeCopy(workflow.folder, codeDir, `${run.workflowId}-${run.id}`, hooks.signal)
      await hooks.save()
      await hooks.log('project copy made', { branch: run.project.branch, from: run.project.base })
    }
    folder = run.project.folder
    if (run.project.removed || !existsSync(folder)) throw new StepError(`The code folder of this run is gone. Its commits are still on the branch ${run.project.branch}. Start a new run.`)
  } else await lookAt(folder)

  const own = step.tools[PROJECT_READ] || step.tools[PROJECT_EDIT] || step.tools[PROJECT_RUN]
  const known = new Map<string, (status: 'done' | 'failed') => Promise<void>>()
  const access: ProjectAccess = {
    folder,
    edit: step.tools[PROJECT_EDIT] ?? null,
    run: step.tools[PROJECT_RUN] ?? null,
    async permit({ kind, id, command = '', fields }) {
      const rule = access[kind]
      if (!own || !rule) return { allow: false, reason: '' }
      const sending = kind === 'run' && isSending(command)
      if (rule === 'allow' && !sending) return { allow: true, always: true }
      const decision = await hooks.ask({
        tool: kind === 'run' ? PROJECT_RUN : PROJECT_EDIT,
        title: kind === 'run' ? 'Project folder: Run command' : 'Project folder: Edit file',
        fields,
        canRepeat: !sending
      })
      if (decision.allow && sending) known.set(id, await hooks.changing('Command', command))
      return decision
    },
    async ended(id, worked) {
      await known.get(id)?.(worked ? 'done' : 'failed')
      known.delete(id)
    }
  }
  return {
    access,
    files: await rulesOf(folder),
    async finish() {
      const copy = run.project
      if (!copy || !changesProject(step)) return []
      hooks.notice('Saving the changes on the branch')
      const problem = await commit(copy, `${workflow.name}: ${step.name}`, hooks.signal)
      if (problem) copy.problem = problem
      else delete copy.problem
      await hooks.save()
      await hooks.log(problem ? 'commit failed' : 'changes committed', { branch: copy.branch, ...(problem ? { problem } : {}) })
      return [{ name: CHANGES, text: await changes(copy, hooks.signal) }]
    }
  }
}

async function rulesOf(folder: string): Promise<PromptFile[]> {
  const found: PromptFile[] = []
  for (const name of RULES) {
    const text = (await read(join(folder, name)).catch(() => null))?.trim()
    // Some projects only point from one of these files to another, or keep the same text twice.
    if (!text || /^@\S+$/.test(text) || found.some((f) => f.text === text)) continue
    found.push({ path: name, text: text.length > MAX_RULES ? `${text.slice(0, MAX_RULES)}\n\n(Cut off here.)` : text, rules: true })
  }
  return found
}

async function git(cwd: string, args: string[], signal?: AbortSignal, minutes = 2): Promise<Ended> {
  try {
    return await runProgram('git', ['-c', 'core.quotepath=off', '-c', 'core.longpaths=true', ...args], {
      cwd,
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_PAGER: '' },
      signal,
      minutes
    })
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error
    throw new StepError('Git is not installed on this computer. Get it from git-scm.com, then try again.')
  }
}

/** The end of what a program said, for a message to the person. */
const said = ({ out, errors }: Ended): string => (errors.trim() || out.trim()).slice(-600)

async function must(cwd: string, args: string[], signal?: AbortSignal): Promise<string> {
  const ended = await git(cwd, args, signal)
  if (ended.code !== 0) throw new StepError(`Git could not do this ("git ${args[0]} ${args[1] ?? ''}"). It said: ${said(ended)}`)
  return ended.out.trim()
}

export async function lookAt(folder: string): Promise<FolderInfo> {
  if (!(await stat(folder).catch(() => null))?.isDirectory()) throw new StepError(`The project folder ${folder} does not exist any more. Pick it again under Start.`)
  const none = { folder, git: false, branch: '', dirty: false }
  const head = await git(folder, ['rev-parse', '--verify', 'HEAD']).catch((error: Error) => {
    if (error instanceof StepError) return null // Without Git, a folder can still be read.
    throw error
  })
  if (head?.code !== 0) return none
  const branch = (await git(folder, ['branch', '--show-current'])).out.trim()
  return { folder, git: true, branch, dirty: (await git(folder, ['status', '--porcelain'])).out.trim() !== '' }
}

/** Makes a second folder with its own branch, from the newest commit of the person's folder. */
export async function makeCopy(source: string, codeDir: string, name: string, signal?: AbortSignal): Promise<ProjectCopy> {
  const info = await lookAt(source)
  if (!info.git) {
    throw new StepError('The project folder has no Git commits, so steps can only read it. Make a first commit, or remove the tools that edit files and run commands.')
  }
  const base = await must(source, ['rev-parse', 'HEAD'], signal)
  // The project can be one folder of a bigger repository. The steps work in the same place inside the copy.
  const inside = (await must(source, ['rev-parse', '--show-prefix'], signal)).replace(/\/$/, '')
  const branches = (await must(source, ['branch', '--list', '--format=%(refname:short)', `aiwf/${name}*`], signal)).split('\n').map((b) => b.trim())
  // The name can be taken when the app was closed while it made the copy.
  let free = name
  for (let n = 2; branches.includes(`aiwf/${free}`) || existsSync(join(codeDir, free)); n++) free = `${name}-${n}`
  const path = join(codeDir, free)
  const branch = `aiwf/${free}`
  await must(source, ['worktree', 'add', '-b', branch, path, base], signal)
  return { source, path, folder: inside ? join(path, inside) : path, branch, base, from: info.branch, dirty: info.dirty }
}

/** Commits what a step changed. If that does not work, everything stays in the folder and the answer says why. */
export async function commit(copy: ProjectCopy, message: string, signal?: AbortSignal): Promise<string> {
  await must(copy.path, ['add', '-A'], signal)
  if ((await git(copy.path, ['diff', '--cached', '--quiet'], signal)).code === 0) return ''
  // The project's own checks run here, just like for a commit made by hand, and those can take a while.
  const ended = await git(copy.path, ['commit', '-m', message], signal, 15)
  return ended.code === 0 ? '' : said(ended)
}

/** Everything the run changed so far. */
export async function changes(copy: ProjectCopy, signal?: AbortSignal): Promise<string> {
  await must(copy.path, ['add', '-A'], signal)
  const text = await must(copy.path, ['diff', '--no-color', '--no-ext-diff', copy.base], signal)
  if (!text) return 'No files were changed.\n'
  if (text.length <= MAX_DIFF) return text + '\n'
  return `${text.slice(0, MAX_DIFF)}\n\n(Cut off here. ${text.length - MAX_DIFF} more characters are on the branch ${copy.branch}.)\n`
}

/** Removes the separate folder. Its branch with all commits stays. Refuses when something is not committed. */
export async function removeCopy(copy: ProjectCopy): Promise<void> {
  if (!existsSync(copy.path)) return void (await git(copy.source, ['worktree', 'prune']))
  if (await must(copy.path, ['status', '--porcelain'])) {
    throw new StepError('Some changes in this folder are not committed, so it was not removed. Commit them, or delete the folder yourself.')
  }
  await must(copy.source, ['worktree', 'remove', copy.path])
}
