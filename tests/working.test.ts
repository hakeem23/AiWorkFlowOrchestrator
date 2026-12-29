import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProjectAccess, ToolResult } from '../src/engine/runner'
import { withWorking } from '../src/gateway/working'
import { bench, call, calls, commands, notices } from './calls'

let dir: string
let folder: string
let answer: (action: { fields: { label: string; value: string }[] }) => { allow: boolean; reason?: string }
const asked: { kind: string; command?: string; fields: { label: string; value: string }[] }[] = []
const ends: boolean[] = []
let access: ProjectAccess
let step = call()

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aiwf-work-'))
  folder = join(dir, 'my project')
  mkdirSync(join(folder, '.git'), { recursive: true })
  mkdirSync(join(dir, 'other'))
  writeFileSync(join(dir, 'other', 'secret.txt'), 'secret')
  symlinkSync(join(dir, 'other'), join(folder, 'link'), 'junction')
  asked.length = ends.length = 0
  answer = () => ({ allow: true })
  step = call()
  access = { folder, edit: 'ask', run: 'ask', permit: async ({ id: _, ...action }) => (asked.push(action), answer(action)), ended: async (_, worked) => void ends.push(worked) } as ProjectAccess
})
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

const use = (name: string, input: object): Promise<ToolResult> => withWorking(bench(undefined, access), step).call(name, input)
const file = (name: string): string => readFileSync(join(folder, name), 'utf8')
const put = (name: string, text: string | Buffer): void => writeFileSync(join(folder, name), text)
const problem = async (name: string, input: object): Promise<string> => {
  const { text, failed } = await use(name, input)
  expect(failed).toBe(true)
  return text
}

it('offers only what the step may do', async () => {
  const names = (o: Partial<ProjectAccess>): string[] => withWorking(bench(undefined, { ...access, ...o }), step).tools.map((t) => t.name).slice(3)
  expect(names({})).toEqual(['edit_project_file', 'write_project_file', 'run_command', 'jira_get'])
  expect(names({ run: null })).toEqual(['edit_project_file', 'write_project_file', 'jira_get'])
  expect(names({ edit: null, run: null })).toEqual(['jira_get'])
  const without = bench()
  expect(withWorking(without, step)).toBe(without)
  // A tool that was not offered is not known at all.
  access = { ...access, run: null }
  await use('run_command', { command: 'echo hi' })
  expect([asked.length, calls]).toEqual([0, [['run_command', { command: 'echo hi' }]]])
})

describe('files', () => {
  it('changes and makes files after the person has seen it', async () => {
    put('a.txt', 'one\ntwo $& three\n')
    expect(await use('edit_project_file', { path: 'a.txt', find: 'two $& ', replace: '$1 مرحبا ' })).toEqual({ text: 'a.txt was saved.', failed: false })
    expect(file('a.txt')).toBe('one\n$1 مرحبا three\n')
    expect(asked).toEqual([{ kind: 'edit', fields: [{ label: 'File', value: 'a.txt' }, { label: 'Replace this', value: 'two $& ' }, { label: 'With this', value: '$1 مرحبا ' }] }])
    await use('write_project_file', { path: 'src\\new\\b.txt', content: 'new' })
    expect([file('src/new/b.txt'), notices, ends]).toEqual(['new', ['Editing a.txt', 'Editing src/new/b.txt'], [true, true]])
  })
  it('keeps the line ends and the mark at the start of a file', async () => {
    put('w.txt', '\uFEFFone\r\ntwo\r\nthree\r\n')
    await use('edit_project_file', { path: 'w.txt', find: 'one\ntwo', replace: '1\n2' })
    expect(file('w.txt')).toBe('\uFEFF1\r\n2\r\nthree\r\n')
    await use('write_project_file', { path: 'w.txt', content: 'a\nb\n' })
    expect(file('w.txt')).toBe('\uFEFFa\r\nb\r\n')
    put('mixed.txt', 'one\r\ntwo\nthree\n')
    await use('edit_project_file', { path: 'mixed.txt', find: 'three', replace: '3' })
    expect(file('mixed.txt')).toBe('one\r\ntwo\n3\n')
  })
  it('never leaves the folder, and never touches what Git keeps', async () => {
    for (const path of ['../other/secret.txt', 'link/secret.txt', 'link/new.txt', join(dir, 'x.txt'), '.git/config', '.GIT/hooks/pre-commit', 'sub/.git/config', '.']) {
      expect(await problem('write_project_file', { path, content: 'x' })).toContain('Nothing was changed')
    }
    expect([asked.length, readFileSync(join(dir, 'other', 'secret.txt'), 'utf8')]).toEqual([0, 'secret'])
  })
  it('says what is wrong before anybody is asked', async () => {
    put('a.txt', 'one one\n')
    const latin = Buffer.from([0x63, 0x61, 0x66, 0xe9])
    put('latin.txt', latin)
    const edit = (path: string, find: string): Promise<string> => problem('edit_project_file', { path, find, replace: 'x' })
    expect(await edit('a.txt', 'two')).toContain('is not in a.txt')
    expect(await edit('a.txt', 'one')).toContain('2 times')
    expect(await edit('a.txt', '')).toContain('which text')
    expect(await edit('none.txt', 'x')).toContain('There is no file none.txt')
    expect(await edit('latin.txt', 'caf')).toContain('not a text file in UTF-8')
    expect(await problem('edit_project_file', { path: 'a.txt', find: 'one' })).toBe('"replace" is missing.')
    expect([asked.length, readFileSync(join(folder, 'latin.txt')).equals(latin)]).toEqual([0, true])
  })
  it('changes nothing after a no, or when the file is another one by then', async () => {
    put('a.txt', 'one\n')
    answer = () => ({ allow: false, reason: 'Not this one' })
    expect(await problem('edit_project_file', { path: 'a.txt', find: 'one', replace: 'two' })).toContain('They said: Not this one')
    answer = () => (put('a.txt', 'one more\n'), { allow: true })
    expect(await problem('edit_project_file', { path: 'a.txt', find: 'one', replace: 'two' })).toContain('changed in the meantime')
    expect(file('a.txt')).toBe('one more\n')
  })
})

describe('commands', () => {
  it('runs a command in the folder, and says how it ended', async () => {
    process.env.SOME_API_KEY = 'fake-key'
    const script = 'console.log(process.cwd().endsWith(\'my project\'), \'مرحبا\', String(process.env.SOME_API_KEY)); console.error(\'warning\')'
    expect(await use('run_command', { command: `node -e "${script}" && echo done`, reason: 'To see' })).toEqual({ text: 'true مرحبا undefined\ndone\n\nwarning', failed: false })
    delete process.env.SOME_API_KEY
    expect(asked[0]!.fields.map((f) => f.label)).toEqual(['Command', 'What for'])
    expect(await use('run_command', { command: 'node -e "process.exit(3)"' })).toEqual({ text: 'It ended with the error code 3.\n\n(It printed nothing.)', failed: true })
    expect([ends, commands.length, notices.length]).toEqual([[true, false], 2, 2])
  })
  it('keeps the start and the end of a long answer', async () => {
    const { text } = await use('run_command', { command: 'node -e "for (let i = 0; i < 20000; i++) console.log(\'line \' + i)"' })
    expect(text.length).toBeLessThan(31_000)
    expect([text.startsWith('line 0'), text.endsWith('line 19999'), text.includes('characters are left out')]).toEqual([true, true, true])
  })
  it('shows the rules what really runs, and refuses more than one line', async () => {
    answer = () => ({ allow: false })
    await use('run_command', { command: 'g^it pu^sh' })
    expect(asked[0]).toEqual({ kind: 'run', command: 'git push', fields: [{ label: 'Command', value: 'g^it pu^sh' }] })
    expect(await problem('run_command', { command: 'echo a\necho b' })).toContain('one line')
    expect(await problem('run_command', { command: ' ' })).toContain('which command')
    expect([asked.length, commands.length]).toEqual([1, 0])
  })
  it('ends the command and all it started when the step is stopped', async () => {
    const control = new AbortController()
    step = call({ signal: control.signal })
    const late = join(folder, 'late.txt').replaceAll('\\', '/')
    setTimeout(() => control.abort(), 700)
    await expect(use('run_command', { command: `node -e "setTimeout(() => require('fs').writeFileSync('${late}', 'x'), 2500)"` })).rejects.toThrow()
    await new Promise((done) => setTimeout(done, 2600))
    expect(() => file('late.txt')).toThrow()
  }, 10_000)
})
