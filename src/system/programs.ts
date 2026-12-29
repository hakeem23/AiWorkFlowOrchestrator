import type { ChildProcess } from 'node:child_process'
import { execFile } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { delimiter, join } from 'node:path'
import { createInterface } from 'node:readline'
import { spawn } from 'cross-spawn'
import { MAC } from './computer'

/** Ends a program and everything it started. A normal kill leaves the children running. */
export function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/t', '/f'], { windowsHide: true, stdio: 'ignore' }).on('error', () => {})
    return
  }
  execFile('/bin/ps', ['-A', '-o', 'pid=,ppid='], (_error, table) => {
    for (const one of [pid, ...startedBy(pid, table ?? '')]) {
      try {
        process.kill(one, 'SIGKILL')
      } catch {
        // It ended by itself.
      }
    }
  })
}

/** Everything that a program started, and what those started. Each line of the table has a program and the one that started it. */
export function startedBy(pid: number, table: string): number[] {
  const all = table.split('\n').map((line) => line.trim().split(/\s+/).map(Number))
  const found = [pid]
  for (const parent of found) for (const [child, by] of all) if (child && by === parent && !found.includes(child)) found.push(child)
  return found.slice(1)
}

const MARK = '--aiwf--'

/**
 * An app that is opened from the Dock only knows the programs of macOS itself. This asks the person's own shell where the
 * others are, such as Node.js, and adds the usual places in case the shell does not answer.
 */
export async function learnPath(): Promise<void> {
  if (!MAC) return
  const line = `echo ${MARK}; /usr/bin/printenv PATH; echo ${MARK}`
  const answer = await runProgram(process.env.SHELL || '/bin/zsh', ['-ilc', line], { cwd: homedir(), minutes: 1 / 6 }).catch(() => null)
  process.env.PATH = joinPaths(answer?.out.split(MARK)[1] ?? '', process.env.PATH ?? '', usualPlaces().join(':'))
}

/** One list of folders without any of them twice. The first list counts most. */
export const joinPaths = (...lists: string[]): string => [...new Set(lists.flatMap((list) => list.trim().split(':')).filter(Boolean))].join(':')

/** Where Homebrew, npm and nvm put programs on a Mac. */
function usualPlaces(): string[] {
  const nvm = join(homedir(), '.nvm', 'versions', 'node')
  const versions = existsSync(nvm) ? readdirSync(nvm).sort((a, b) => b.localeCompare(a, 'en', { numeric: true })) : []
  return ['/opt/homebrew/bin', '/usr/local/bin', join(homedir(), '.local', 'bin'), join(homedir(), '.npm-global', 'bin'), ...versions.map((v) => join(nvm, v, 'bin'))]
}

/** Looks for a program in PATH, and then where its installer puts it. PATH misses what was installed after this app was opened. */
export function findProgram(name: string, places: string[]): string | null {
  const names = process.platform === 'win32' ? [`${name}.exe`, `${name}.cmd`] : [name]
  for (const dir of [...(process.env.PATH ?? '').split(delimiter), ...places]) {
    for (const file of names) if (dir && existsSync(join(dir, file))) return join(dir, file)
  }
  return null
}

/** Starts a program that prints its messages as JSON, one on each line. */
export function startProgram(file: string, args: string[], options: { cwd: string; env: NodeJS.ProcessEnv }, signal: AbortSignal) {
  signal.throwIfAborted()
  const child = spawn(file, args, { ...options, windowsHide: true })
  let errors = ''
  let failed: Error | undefined
  child.stdout!.setEncoding('utf8')
  child.stderr!.setEncoding('utf8').on('data', (part) => (errors = (errors + part).slice(-4000)))
  child.stdin!.on('error', () => {}) // It may exit before it has read everything. The exit itself is reported.
  child.on('error', (error) => (failed = error))
  const closed = new Promise<void>((done) => child.once('close', () => done()).once('error', () => done()))
  const kill = (): void => void (child.pid && killTree(child.pid))
  signal.addEventListener('abort', kill, { once: true })

  return {
    child,
    events: events(child),
    errors: () => failed?.message ?? errors,
    /** False when the system did not even start it. Then it did nothing, so trying again is safe. */
    started: () => child.pid !== undefined,
    /** Makes sure the program is gone before the step ends. If it is not done, it must not go on for even a moment. */
    async end(done = true): Promise<void> {
      signal.removeEventListener('abort', kill)
      if (child.exitCode === null && !failed) {
        const slow = setTimeout(kill, done ? 300 : 0)
        child.stdin!.end()
        await closed
        clearTimeout(slow)
      }
    }
  }
}

async function* events(child: ChildProcess): AsyncGenerator<any> {
  for await (const line of createInterface({ input: child.stdout! })) {
    if (!line.startsWith('{')) continue
    try {
      yield JSON.parse(line)
    } catch {
      // A line cut off by the end of the program.
    }
  }
}

export interface Ended {
  code: number
  out: string
  errors: string
}

/** Runs a program to its end and returns what it printed. */
export function runProgram(
  file: string,
  args: string[],
  /** `keep` is how many bytes of the end are kept. `asWritten` passes the arguments on without quotes around them. */
  options: { cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal; minutes?: number; keep?: number; asWritten?: boolean }
): Promise<Ended> {
  return new Promise((done, fail) => {
    const limit = AbortSignal.timeout((options.minutes ?? 2) * 60_000)
    const signal = options.signal ? AbortSignal.any([options.signal, limit]) : limit
    signal.throwIfAborted()
    const child = spawn(file, args, { cwd: options.cwd, env: options.env ?? process.env, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], windowsVerbatimArguments: options.asWritten })
    const out: Buffer[] = []
    const errors: Buffer[] = []
    const collect = (parts: Buffer[]): ((part: Buffer) => void) => {
      let size = 0
      return (part) => {
        size += parts.push(part) && part.length
        while (options.keep && size - parts[0]!.length > options.keep) size -= parts.shift()!.length
      }
    }
    child.stdout!.on('data', collect(out))
    child.stderr!.on('data', collect(errors))
    const stop = (): void => {
      if (child.pid) killTree(child.pid)
      fail(signal.reason)
    }
    signal.addEventListener('abort', stop, { once: true })
    child.once('error', (error) => {
      signal.removeEventListener('abort', stop)
      fail(error)
    })
    child.once('close', (code) => {
      signal.removeEventListener('abort', stop)
      done({ code: code ?? -1, out: Buffer.concat(out).toString('utf8'), errors: Buffer.concat(errors).toString('utf8') })
    })
  })
}

/** Splits a command line into the program and its arguments. Quotes keep spaces together. */
export function splitCommand(line: string): string[] {
  return [...line.matchAll(/(?:[^\s"]+|"[^"]*")+/g)].map(([part]) => part.replaceAll('"', ''))
}
