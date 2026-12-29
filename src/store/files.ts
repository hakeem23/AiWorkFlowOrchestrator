import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'

let count = 0

/** Writes a file in one move, so that a crash never leaves half of it behind. */
export async function save(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}-${++count}.tmp`
  await writeFile(temp, text, 'utf8')
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(temp, path)
    } catch (error) {
      // Windows refuses for a moment while an antivirus or an editor has the file open.
      const busy = ['EPERM', 'EACCES', 'EBUSY'].includes((error as NodeJS.ErrnoException).code ?? '')
      if (!busy || attempt === 6) {
        await rm(temp, { force: true })
        throw error
      }
      await sleep(attempt * 50)
    }
  }
}

/** Reads a text file. Returns null when it does not exist. */
export async function read(path: string): Promise<string | null> {
  try {
    // Notepad may add an invisible mark at the start.
    return (await readFile(path, 'utf8')).replace(/^\uFEFF/, '')
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

/** Saves only when the text is different, so unchanged files keep their date. */
export async function saveIfChanged(path: string, text: string): Promise<void> {
  if ((await read(path)) !== text) await save(path, text)
}

export async function readJson<T>(path: string, schema: z.ZodType<T>): Promise<T | null> {
  const text = await read(path)
  if (text === null) return null
  const file = join(basename(dirname(path)), basename(path))
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    throw new Error(`${file} is not valid JSON.`)
  }
  const result = schema.safeParse(data)
  if (!result.success) throw new Error(`${file} has a problem at ${where(result.error)}`)
  return result.data
}

/** Names the first problem in a file, for example "steps > 2 > writes: Invalid input". */
export function where(error: z.ZodError): string {
  const issue = error.issues[0]!
  const path = issue.path.map((p) => (typeof p === 'number' ? p + 1 : String(p))).join(' > ')
  return `${path || 'the top level'}: ${issue.message}`
}

export const json = (data: unknown): string => JSON.stringify(data, null, 2) + '\n'
