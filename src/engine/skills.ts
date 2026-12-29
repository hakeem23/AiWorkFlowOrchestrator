import type { SkillCopy } from '../shared/skill'
import type { AiStep, Workflow } from '../shared/workflow'
import type { ToolDef, ToolResult, Workbench } from './runner'

export const OPEN_SKILL = 'open_skill'

/** How the skills of a step reach the model. */
export interface StepSkills {
  /** Their full text is part of the prompt. */
  full: SkillCopy[]
  /** Only the name and description are. The model opens them when it needs them. */
  named: SkillCopy[]
  /** The ones that the tool can open, because there is more to read. */
  openable: SkillCopy[]
}

/** A skill of the step itself always counts, so it comes in full. One of the workflow is only there in case it is needed. */
export function skillsOf(workflow: Pick<Workflow, 'skills'>, step: Pick<AiStep, 'skills'>, copies: SkillCopy[], canUseTools: boolean): StepSkills {
  const find = (names: string[]): SkillCopy[] => names.flatMap((name) => copies.find((c) => c.name === name) ?? [])
  const own = find(step.skills)
  const others = find(workflow.skills.filter((name) => !step.skills.includes(name)))
  // A model that cannot open anything gets everything at once.
  if (!canUseTools) return { full: [...own, ...others], named: [], openable: [] }
  return { full: own, named: others, openable: [...own.filter((s) => Object.keys(s.files).length), ...others] }
}

/** For a step without tools of its own. */
export const EMPTY_BENCH: Workbench = {
  tools: [],
  call: async () => ({ text: 'There is no such tool.', failed: true }),
  project: null,
  files: [],
  finish: async () => [],
  close: async () => {}
}

/** Adds the tool that opens skills to what a step can use. It only knows the copies of this run, and no other files. */
export function withSkills(bench: Workbench | null, skills: SkillCopy[], opened: (what: string) => void): Workbench | null {
  if (!skills.length) return bench
  const inner = bench ?? EMPTY_BENCH
  return {
    ...inner,
    tools: [...inner.tools, definition(skills)],
    async call(name, input) {
      if (name !== OPEN_SKILL) return inner.call(name, input)
      const { skill, file } = (input ?? {}) as { skill?: unknown; file?: unknown }
      const result = open(skills, String(skill ?? ''), typeof file === 'string' ? file.trim() : '')
      if (!result.failed) opened([skill, file].filter(Boolean).join(': '))
      return result
    }
  }
}

const definition = (skills: SkillCopy[]): ToolDef => ({
  name: OPEN_SKILL,
  description: 'Opens one of the skills that the person added to this workflow. Returns its text and the names of its other files. Give a file name to read one of those.',
  input: {
    type: 'object',
    properties: {
      skill: { type: 'string', enum: skills.map((s) => s.name) },
      file: { type: 'string', description: 'Leave it out to read the skill itself.' }
    },
    required: ['skill']
  }
})

function open(skills: SkillCopy[], name: string, file: string): ToolResult {
  const skill = skills.find((s) => s.name === name)
  if (!skill) return { text: `There is no skill called "${name}". These are there: ${skills.map((s) => s.name).join(', ')}.`, failed: true }
  const others = Object.keys(skill.files)
  if (!file) return { text: [skill.text, others.length ? `Other files of this skill: ${others.join(', ')}` : ''].filter(Boolean).join('\n\n'), failed: false }
  const path = file.replaceAll('\\', '/').replace(/^\.\//, '')
  if (Object.hasOwn(skill.files, path)) return { text: skill.files[path]!, failed: false }
  return { text: `This skill has no file called "${file}". ${others.length ? `These are there: ${others.join(', ')}.` : 'It has no other files.'}`, failed: true }
}
