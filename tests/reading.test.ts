import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ProjectAccess, ToolResult } from '../src/engine/runner'
import { inside, withReading } from '../src/gateway/reading'
import { bench, calls } from './calls'

let dir: string
let folder: string
const told: string[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'aiwf-read-'))
  folder = join(dir, 'my project')
  told.length = 0
  const files = {
    '.gitignore': 'dist/\n*.log\n', 'src/app.ts': 'export const one = 1\nexport const two = 2\n', 'src/deep/more.ts': 'const ONE = 1\n',
    'src/ملاحظات عربية.md': 'سطر أول\nسطر ثان\n', 'readme.md': '\uFEFF# Hello\n', 'empty.txt': '', 'dist/app.js': 'const one = 1', 'node_modules/x/index.js': 'const one = 1'
  }
  for (const [path, text] of Object.entries(files)) put(path, text)
  mkdirSync(join(dir, 'other'))
  writeFileSync(join(dir, 'other', 'secret.txt'), 'const one = "secret"\n')
  symlinkSync(join(dir, 'other'), join(folder, 'link'), 'junction')
})
afterEach(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

function put(path: string, text: string | Buffer): void {
  mkdirSync(join(folder, path, '..'), { recursive: true })
  writeFileSync(join(folder, path), text)
}
const git = (...args: string[]): void => void execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', ...args], { cwd: folder, stdio: 'ignore' })
const use = (tool: string, input: object = {}): Promise<ToolResult> =>
  withReading(bench(undefined, { folder } as ProjectAccess), (text) => told.push(text)).call(`${tool}_project_file${tool === 'read' ? '' : 's'}`, input)
const text = async (tool: string, input?: object): Promise<string> => {
  const { text, failed } = await use(tool, input)
  expect(failed).toBe(false)
  return text
}
const problem = async (tool: string, input?: object): Promise<string> => {
  const { text, failed } = await use(tool, input)
  expect(failed).toBe(true)
  return text
}

it('adds its tools in front of the others, and only when there is a project', async () => {
  const all = withReading(bench(undefined, { folder } as ProjectAccess), () => {})
  expect(all.tools.map((t) => t.name)).toEqual(['list_project_files', 'read_project_file', 'search_project_files', 'jira_get'])
  expect(await all.call('jira_get', { key: 'A-1' })).toEqual({ text: 'Ticket: fix the login', failed: false })
  expect(calls).toEqual([['jira_get', { key: 'A-1' }]])
  const without = bench()
  expect(withReading(without, () => {})).toBe(without)
})

it('knows what is in the folder', async () => {
  const look = (path: string): Promise<string | null> => inside(folder, path)
  expect(await Promise.all(['src/app.ts', 'src\\..\\readme.md', join(folder, 'new', 'file.txt'), folder, '..secret'].map(look))).toEqual(['src/app.ts', 'readme.md', 'new/file.txt', '', '..secret'])
  expect(await Promise.all(['..', '../other/secret.txt', '../my project 2/a', 'link/secret.txt', 'link/new.txt', dir, 'C:/Windows/win.ini', 'Z:/x', '//server/share/x'].map(look))).toEqual(Array(9).fill(null))
})

describe.each([['with Git', true], ['without Git', false]])('%s', (_name, known) => {
  beforeEach(() => {
    if (!known) return
    git('init', '-q')
    git('add', 'src/app.ts', 'readme.md')
    git('commit', '-qm', 'x')
  })
  // Without Git, nobody says that "dist" is not worth reading. "node_modules" never is.
  const built = known ? [] : ['dist/app.js']
  const extra = known ? ['node_modules/x/index.js'] : []

  it('lists files', async () => {
    const all = [...['.gitignore'], ...built, 'empty.txt', ...extra, 'readme.md', 'src/app.ts', 'src/deep/more.ts', 'src/ملاحظات عربية.md']
    expect((await text('list')).split('\n')).toEqual(all)
    expect(await text('list', { path: './' })).toBe(all.join('\n'))
    expect(await text('list', { path: 'src\\deep\\' })).toBe('src/deep/more.ts')
    expect(await text('list', { path: '*.ts' })).toBe('src/app.ts\nsrc/deep/more.ts')
    expect(await text('list', { path: 'src/*.ts' })).toBe('src/app.ts')
    expect(await text('list', { path: 'readme.md' })).toBe('readme.md')
    expect(await text('list', { path: '*.py' })).toBe('(There are no files.)')
    expect(await problem('list', { path: 'lib' })).toBe('There is no lib in the project folder.')
    for (const path of ['..', '../*', '../other/*.txt', 'link', 'link/*', 'C:/Windows/*']) expect(await use('list', { path })).toMatchObject({ failed: true })
    rmSync(join(folder, 'src/app.ts'))
    expect(await text('list', { path: '*.ts' })).toBe('src/deep/more.ts')
    expect(told[0]).toBe('Looking at the files of the project')
  })
  it('searches', async () => {
    expect((await text('search', { find: 'one = \\d' })).split('\n').sort()).toEqual([...[...built, ...extra].map((file) => `${file}:1:const one = 1`), 'src/app.ts:1:export const one = 1'])
    expect(await text('search', { find: 'one', path: 'node_modules/x' })).toBe('node_modules/x/index.js:1:const one = 1')
    expect(await text('search', { find: '(?i)ONE', path: 'src' })).toBe('src/app.ts:1:export const one = 1\nsrc/deep/more.ts:1:const ONE = 1')
    expect(await text('search', { find: 'const', path: 'src/**/m*.ts' })).toBe('src/deep/more.ts:1:const ONE = 1')
    expect(await text('search', { find: 'ثان' })).toBe('src/ملاحظات عربية.md:2:سطر ثان')
    expect(await text('search', { find: '--help' })).toBe('(Nothing was found.)')
    expect(await text('search', { find: 'secret' })).toBe('(Nothing was found.)')
    expect(await problem('search', { find: '(' })).toMatch(/parenthes/)
    expect(await problem('search', {})).toBe('Say what to find.')
    expect(await problem('search', { find: 'one', path: '../other' })).toContain('outside of the project folder')
    put('src/wide.ts', `const wide = '${'x'.repeat(5000)}'`)
    expect(await text('search', { find: 'wide' })).toMatch(/^src\/wide\.ts:1:const wide = 'x{272}…$/)
  })
})

it('reads files, long ones in parts', async () => {
  expect(await text('read', { path: 'src/app.ts' })).toBe('export const one = 1\nexport const two = 2\n')
  expect(await text('read', { path: 'src/app.ts', from: 2 })).toBe('export const two = 2\n')
  expect(await text('read', { path: 'readme.md' })).toBe('# Hello\n')
  expect(await text('read', { path: 'empty.txt' })).toBe('(This file is empty.)')
  const lines = Array.from({ length: 3000 }, (_, i) => `line ${i + 1} of a long file`)
  put('long.txt', lines.join('\n'))
  let from = 1
  const seen: string[] = []
  for (;;) {
    const part = await text('read', { path: 'long.txt', from })
    expect(part.length).toBeLessThan(30_200)
    const more = /\n\n\(These are the lines (\d+) to (\d+) of 3000\. Read on with "from": (\d+)\.\)$/.exec(part)
    seen.push(...(more ? part.slice(0, more.index) : part).split('\n'))
    if (!more) break
    expect(Number(more[1])).toBe(from)
    from = Number(more[3])
  }
  expect(seen).toEqual(lines)
  put('one-line.json', 'x'.repeat(100_000))
  expect(await text('read', { path: 'one-line.json' })).toMatch(/^x{30000}\n\n\(Line 1 is too long to show the rest of it\.\)$/)
  put('picture.png', Buffer.from([137, 80, 78, 71, 0, 0, 1]))
  expect(await problem('read', { path: 'picture.png' })).toBe('picture.png is not a text file.')
  expect(await problem('read', { path: 'src' })).toBe('src is a folder. Use list_project_files to see what is in it.')
  expect(await problem('read', { path: 'src/none.ts' })).toBe('There is no file src/none.ts in the project folder.')
  expect(await problem('read', { path: 'src/app.ts', from: 9 })).toBe('src/app.ts only has 3 lines.')
  for (const path of ['../other/secret.txt', 'link/secret.txt', join(dir, 'other', 'secret.txt')]) expect(await problem('read', { path })).toBe(`${path} is outside of the project folder.`)
  expect(told[0]).toBe('Reading src/app.ts')
})
