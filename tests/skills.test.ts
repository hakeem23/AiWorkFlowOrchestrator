import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { MAX_MEMORY, givenNotes } from '../src/shared/memory'
import { MemoryStore } from '../src/store/memory'
import { SkillStore, isSafePath, readSkill } from '../src/store/skills'

let root: string
let skills: SkillStore
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'aiwf-skills-'))
  skills = new SkillStore(join(root, 'data'))
})
afterEach(() => rm(root, { recursive: true, force: true }))
const put = async (path: string, text: string | Buffer): Promise<void> => {
  await mkdir(dirname(join(root, path)), { recursive: true })
  await writeFile(join(root, path), text)
}
const skill = (description: string, text = 'Do it.'): string => `---\nname: x\ndescription: ${description}\n---\n\n${text}\n`

describe('a SKILL.md file', () => {
  it('is read leniently, but needs a description', () => {
    expect(readSkill('---\r\nname: a\r\ndescription: >\r\n  Two\r\n  lines\r\n---\r\n# Hi\r\n')).toEqual({ description: 'Two lines', text: '# Hi', problem: '' })
    // The most common mistake: a colon without quotes.
    expect(readSkill(skill('Use when: the person writes emails'))).toMatchObject({ description: 'Use when: the person writes emails', problem: '' })
    expect(readSkill('Just text').problem).toContain('does not start with a header')
    expect(readSkill('---\nname: a\n---\nText').problem).toContain('no description')
    expect(readSkill('---\nname: [a\n---\nText').problem).toContain('not valid YAML')
    expect(readSkill('---\n---\nText')).toMatchObject({ text: 'Text' })
  })
  it('can have a line in its text that looks like the end of a header', () => {
    expect(readSkill(skill('d', 'One\n\n---\n\nTwo')).text).toBe('One\n\n---\n\nTwo')
  })
})

describe('the library', () => {
  it('has shared skills and skills of one workflow', async () => {
    await skills.create({ name: 'tone', owner: '' }, { description: ' How emails\nsound ', text: 'Be short.\r\n' })
    await skills.create({ name: 'tone', owner: 'emails' }, { description: 'Mine', text: 'Be long.' })
    expect(await skills.list()).toEqual([
      { name: 'tone', owner: '', description: 'How emails sound', files: [], scripts: false, problem: '' },
      { name: 'tone', owner: 'emails', description: 'Mine', files: [], scripts: false, problem: '' }
    ])
    expect(await readFile(join(root, 'data/skills/tone/SKILL.md'), 'utf8')).toBe('---\nname: tone\ndescription: How emails sound\n---\n\nBe short.\n')
    expect(await skills.read({ name: 'tone', owner: 'emails' })).toEqual({ description: 'Mine', text: 'Be long.' })
    await expect(skills.create({ name: 'tone', owner: '' }, { description: 'x', text: 'x' })).rejects.toThrow('already have')
    await expect(skills.create({ name: 'Tone 2', owner: '' }, { description: 'x', text: 'x' })).rejects.toThrow('small letters')
    await expect(skills.create({ name: 'new', owner: '' }, { description: ' ', text: 'x' })).rejects.toThrow('what the skill is for')
    await expect(skills.create({ name: 'new', owner: '../..' }, { description: 'x', text: 'x' })).rejects.toThrow()
  })
  it('keeps what others wrote in the header when the text is changed', async () => {
    await put('data/skills/tone/SKILL.md', '---\nname: tone\n# mine\ndescription: Old\nlicense: MIT\nmetadata:\n  author: Dana\n---\nOld text')
    await skills.save({ name: 'tone', owner: '' }, { description: 'New: with a colon', text: 'New text' })
    expect(await readFile(join(root, 'data/skills/tone/SKILL.md'), 'utf8')).toBe(
      '---\nname: tone\n# mine\ndescription: "New: with a colon"\nlicense: MIT\nmetadata:\n  author: Dana\n---\n\nNew text\n'
    )
    await expect(skills.save({ name: 'gone', owner: '' }, { description: 'x', text: 'x' })).rejects.toThrow('not in its folder')
  })
  it('shows what is wrong with a skill instead of hiding it', async () => {
    await put('data/skills/empty/other.md', 'x')
    await put('data/skills/bad/SKILL.md', 'No header')
    expect((await skills.list()).map((s) => [s.name, s.problem])).toEqual([
      ['bad', 'Its SKILL.md does not start with a header that has a description.'],
      ['empty', 'Its folder has no SKILL.md file.']
    ])
  })
  it('copies a skill with all its files, and says when it brings programs', async () => {
    await put('mine/Email Tone/SKILL.md', skill('d'))
    await put('mine/Email Tone/references/a.md', 'A')
    await put('mine/Email Tone/scripts/run.py', 'print(1)')
    await put('mine/Email Tone/logo.png', Buffer.from([137, 80, 78, 71, 0, 1]))
    await put('mine/Email Tone/.git/config', 'secret')
    expect(await skills.addFolder(join(root, 'mine/Email Tone'), '')).toEqual(['email-tone'])
    expect(await skills.addFolder(join(root, 'mine/Email Tone'), '')).toEqual(['email-tone-2'])
    expect((await skills.list())[0]).toMatchObject({ files: ['logo.png', 'references/a.md', 'scripts/run.py'], scripts: true })
    // A run gets the text files only.
    expect((await skills.copy({ name: 'email-tone', owner: '' })).files).toEqual({ 'references/a.md': 'A', 'scripts/run.py': 'print(1)' })
    const files = await skills.files({ name: 'email-tone', owner: '' })
    expect(Object.keys(files)).toEqual(['SKILL.md', 'logo.png', 'references/a.md', 'scripts/run.py'])
    await skills.addFiles({ name: 'again', owner: 'w' }, files)
    expect(await skills.files({ name: 'again', owner: 'w' })).toEqual(files)
  })
  it('takes all skills from a folder that has several, or none if one is damaged', async () => {
    await put('several/one/SKILL.md', skill('d'))
    await put('several/two/SKILL.md', skill('d'))
    await put('several/notes/readme.md', 'x')
    expect((await skills.addFolder(join(root, 'several'), '')).sort()).toEqual(['one', 'two'])
    await put('several/three/SKILL.md', 'no header')
    await expect(skills.addFolder(join(root, 'several'), 'w')).rejects.toThrow('three: Its SKILL.md')
    expect((await skills.list()).filter((s) => s.owner === 'w')).toEqual([])
    await expect(skills.addFolder(join(root, 'several/notes'), '')).rejects.toThrow('no SKILL.md')
  })
  it('never writes outside the folder of a skill', async () => {
    for (const path of ['../x', 'a/../../x', '/x', 'C:/x', 'a\\..\\x', 'a//b', 'con', 'a/nul.txt', 'x.', 'a:b', '..', '']) expect(isSafePath(path), path).toBe(false)
    for (const path of ['SKILL.md', 'references/tone.md', '.config/a.json', 'مرجع/نبرة.md']) expect(isSafePath(path), path).toBe(true)
    await expect(skills.addFiles({ name: 'evil', owner: '' }, { 'SKILL.md': skill('d'), '../../../x.md': 'x' })).rejects.toThrow('unsafe name')
    expect(await readdir(join(root, 'data/skills'))).toEqual([])
    for (const name of ['../..', 'a/b', '..']) await expect(skills.read({ name, owner: '' })).rejects.toThrow('not the name')
  })
})

describe('memory', () => {
  it('is one file per note, in the order they were added', async () => {
    const memory = new MemoryStore(join(root, 'workflows'))
    expect(await memory.list('w')).toEqual([])
    await Promise.all(Array.from({ length: 12 }, (_, i) => memory.add('w', ` Note ${i} `)))
    const notes = await memory.list('w')
    expect(notes.map((n) => n.id.split('-').at(-1))).toEqual(Array.from({ length: 12 }, (_, i) => String(i + 1)))
    expect(new Set(notes.map((n) => n.text)).size).toBe(12)
    await memory.save('w', notes[0]!.id, 'Changed')
    expect((await memory.list('w'))[0]!.text).toBe('Changed')
    await expect(memory.add('w', ' ')).rejects.toThrow('what to remember')
    await expect(memory.save('w', notes[0]!.id, ' ')).rejects.toThrow('cannot be empty')
    expect(() => memory.path('w', '../x')).toThrow()
  })
  it('gives the steps the newest notes when there are too many', () => {
    const notes = ['old', 'middle', 'new'].map((id) => ({ id, text: id.padEnd(MAX_MEMORY / 2 - 10, '.') }))
    expect(givenNotes(notes).map((n) => n.id)).toEqual(['middle', 'new'])
  })
})
