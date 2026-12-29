import { z } from 'zod'
import { Id } from './workflow'

// A skill is a folder with a SKILL.md file, in the open format of agentskills.io. The name of the folder is its name.

/** A skill as the library shows it. */
export interface SkillView {
  name: string
  /** Says when the skill is useful. Models read this to decide whether they open it. */
  description: string
  /** The id of the only workflow that can use it, or '' when all of them can. */
  owner: string
  /** Its other files, such as "references/tone.md". */
  files: string[]
  /** True when it brings programs. The app never runs those. */
  scripts: boolean
  /** Why it cannot be used, or ''. */
  problem: string
}

/** The two parts of a SKILL.md file that people write. */
export interface SkillText {
  description: string
  text: string
}

/** What a run keeps of a skill, so that later changes in the library do not matter to it. */
export const SkillCopy = z.object({
  name: z.string(),
  description: z.string(),
  text: z.string(),
  /** Its other files that are text, by path. */
  files: z.record(z.string(), z.string()).default({})
})
export type SkillCopy = z.infer<typeof SkillCopy>

/** Says what is wrong with the name of a new skill, or returns '' when it is fine. */
export function skillNameProblem(name: string): string {
  if (!name) return 'Enter a name.'
  if (name.length > 64) return 'Use a shorter name.'
  if (!/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name)) return 'Use small letters, numbers and single hyphens, such as email-tone.'
  return Id.safeParse(name).success ? '' : 'Windows does not allow this name.'
}

/** The skills that one workflow can use. Its own ones come before shared ones with the same name. */
export function skillsFor<T extends Pick<SkillView, 'name' | 'owner'>>(skills: T[], workflowId: string): T[] {
  const own = skills.filter((s) => s.owner === workflowId)
  return [...own, ...skills.filter((s) => !s.owner && !own.some((o) => sameName(o.name, s.name)))]
}

/** Two names that differ only in upper and lower case are the same folder on Windows. */
export const sameName = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase()
