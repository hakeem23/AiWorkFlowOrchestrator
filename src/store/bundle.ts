import { z } from 'zod'
import type { ImportChoices, ImportPreview } from '../shared/api'
import { DEFAULT_ADDRESS, PROVIDERS, Provider, cleanAddress, isThisComputer, qwenRegion, type Connection, type SignIn } from '../shared/connection'
import { Branches, In, arrange, canGoBack, comesBefore, isBlock, links } from '../shared/flow'
import { Every } from '../shared/schedule'
import { sameName, skillNameProblem, skillsFor, type SkillView } from '../shared/skill'
import { PROJECT, Rule, findTool, splitRef, toolRef, toolTitle, words, type ServiceView } from '../shared/tool'
import {
  ANSWERS,
  CHANGES,
  DEFAULT_LIMITS,
  DEFAULT_TRIES,
  START_FILE,
  Workflow,
  fileNameProblem,
  isAi,
  slug,
  unique,
  usesSkill,
  type Start,
  type Step,
  type StoredWorkflow
} from '../shared/workflow'
import { json } from './files'
import { isProgram, isSafePath, readSkill, type SkillFiles } from './skills'
import { tidyPlace } from './workflows'

// The export file: one JSON file with one workflow, or with everything.
// It never holds keys, sign-ins, runs, memory, or folder paths of this computer.

const FileConnection = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1).max(120),
  provider: z.string(),
  signIn: z.string(),
  address: z.string().optional()
})

const StepBase = z.object({ id: z.string().min(1), name: z.string().trim().min(1).max(120), in: In })
const FileAiStep = StepBase.extend({
  type: z.literal('ai'),
  connection: z.string().nullish(),
  model: z.string().nullish(),
  effort: z.string().nullish(),
  instructions: z.string().default(''),
  skills: z.array(z.string()).default([]),
  tools: z.record(z.string(), z.string()).default({}),
  reads: z.array(z.string()).default([]),
  writes: z.string().default(''),
  limits: z.object({ maxMinutes: z.number().optional(), maxCostUsd: z.number().optional() }).default({}),
  asks: z.boolean().default(false),
  mayEnd: z.boolean().default(false),
  onFail: z.object({ goTo: z.string(), maxTimes: z.number().optional() }).nullish()
})
const FileStep = z.discriminatedUnion('type', [
  FileAiStep,
  StepBase.extend({ type: z.literal('approval'), shows: z.string().nullish(), onReject: z.string().nullish() }),
  StepBase.extend({ type: z.literal('parallel'), branches: Branches }),
  StepBase.extend({ type: z.literal('condition'), branches: Branches, decides: z.string().nullish() })
])
const KINDS = FileStep.options.map((o) => o.shape.type.value as string)

const FileSkill = z.object({
  name: z.string().trim().min(1).max(120),
  files: z.record(z.string(), z.union([z.string(), z.object({ base64: z.base64() })])).default({})
})

const FileWorkflow = z.object({
  name: z.string().trim().min(1).max(120),
  instructions: z.string().default(''),
  /** The skills for every step, by name. */
  skills: z.array(z.string()).default([]),
  /** The skills that only this workflow has. */
  ownSkills: z.array(FileSkill).max(200).default([]),
  memory: z.boolean().default(false),
  start: z
    .object({ type: z.string(), fields: z.array(z.string()).default([]), every: z.string().optional(), at: z.string().optional() })
    .default({ type: 'manual', fields: [] }),
  steps: z.array(FileStep).max(100),
  links: z.array(z.object({ from: z.string(), to: z.string(), when: z.string().optional() })).default([])
})

const Bundle = z.object({
  format: z.literal('aiworkflow'),
  version: z.literal(1),
  connections: z.array(FileConnection).default([]),
  skills: z.array(FileSkill).max(1000).default([]),
  general: z.object({ instructions: z.string(), toolRules: z.record(z.string(), z.string()).default({}) }).optional(),
  workflows: z.array(FileWorkflow).min(1).max(200)
})
export type Bundle = z.infer<typeof Bundle>

// Export

/** What belongs to all workflows together. Only part of an export of everything. */
export interface General {
  instructions: string
  services: ServiceView[]
}

/** A skill with everything in its folder. */
export interface FullSkill {
  name: string
  owner: string
  files: SkillFiles
}

/** The skills that belong in an export: the ones its workflows use, and with everything also all other shared ones. */
export function skillsToExport(workflows: StoredWorkflow[], skills: SkillView[], everything: boolean): SkillView[] {
  const used = new Set(workflows.flatMap((w) => skillsFor(skills, w.id).filter((s) => s.owner || usesSkill(w, s.name))))
  return skills.filter((s) => !s.problem && (used.has(s) || (everything && !s.owner)))
}

export function exportText(workflows: StoredWorkflow[], connections: Connection[], skills: FullSkill[], general: General | null, at: Date): string {
  const ownedBy = (owner: string): Omit<FullSkill, 'owner'>[] => skills.filter((s) => s.owner === owner).map(({ name, files }) => ({ name, files }))
  const used = new Set(workflows.flatMap((w) => w.steps.filter(isAi).map((s) => s.connection)))
  return json({
    format: 'aiworkflow',
    version: 1,
    exportedAt: at.toISOString(),
    connections: connections
      .filter((c) => general !== null || used.has(c.id))
      .map(({ id, name, provider, signIn, address }) => ({ id, name, provider, signIn, address })),
    skills: ownedBy(''),
    ...(general === null
      ? {}
      : {
          general: {
            instructions: general.instructions,
            toolRules: Object.fromEntries(general.services.flatMap((s) => s.tools.map((t) => [toolRef(s.id, t.name), t.rule])))
          }
        }),
    workflows: workflows.map((w) => ({
      name: w.name,
      instructions: w.instructions,
      skills: w.skills,
      ...(ownedBy(w.id).length ? { ownSkills: ownedBy(w.id) } : {}),
      memory: w.memory,
      start: exportedStart(w.start),
      steps: w.steps.map((step) => {
        if (!isAi(step)) return tidyPlace(step)
        const { onFail, asks, mayEnd, ...rest } = tidyPlace(step)
        // A step can still point to a connection that was removed. The file must not.
        const connection = connections.some((c) => c.id === step.connection) ? step.connection : null
        return { ...rest, connection, ...(asks ? { asks } : {}), ...(mayEnd ? { mayEnd } : {}), ...(onFail ? { onFail } : {}) }
      }),
      links: links(w.steps)
    }))
  })
}

/** A schedule is never on in a file. Whoever imports it decides that. */
const exportedStart = (start: Start): object =>
  start.type === 'manual' ? start : { type: start.type, every: start.every, ...(start.every === '1 day' ? { at: start.at } : {}) }

const LOOKS_LIKE_KEY = /\b(sk-[\w-]{16,}|AIza[\w-]{20,}|gh[pousr]_\w{20,}|github_pat_\w{20,}|xox[abp]-[\w-]{10,}|AKIA[0-9A-Z]{16})/

/** Returns the first characters of a key found in the text, or ''. `keys` are the ones saved in this app. */
export function findKey(text: string, keys: string[]): string {
  const found = keys.find((key) => key.length >= 8 && text.includes(key)) ?? text.match(LOOKS_LIKE_KEY)?.[0]
  return found ? found.slice(0, 6) : ''
}

// Import

/** Checks a file and explains the first problem in plain words. Throws, so nothing is changed on a bad file. */
export function readBundle(text: string): Bundle {
  let data: any
  try {
    data = JSON.parse(text.replace(/^\uFEFF/, ''))
  } catch {
    throw new Error('This file is not valid JSON.')
  }
  if (data?.format !== 'aiworkflow') throw new Error('This JSON file was not exported from this app.')
  if (data.version !== 1) throw new Error('This file comes from a different version of the app. Update the app, then try again.')
  if (!Array.isArray(data.workflows) || !data.workflows.length) throw new Error('This file has no workflows in it.')

  // A step this version cannot run must stop the import. Leaving out an approval would remove a safety check.
  for (const w of data.workflows) {
    for (const s of Array.isArray(w?.steps) ? w.steps : []) {
      if (typeof s?.type === 'string' && !KINDS.includes(s.type)) {
        throw new Error(`"${s.name}" in "${w.name}" is a kind of step that this version of the app does not know.`)
      }
    }
  }

  const result = Bundle.safeParse(data)
  if (!result.success) {
    const [top, w, list, s] = result.error.issues[0]!.path
    const workflow = top === 'workflows' && typeof w === 'number' ? data.workflows[w] : null
    const name = typeof workflow?.name === 'string' && workflow.name.trim() ? `"${workflow.name}"` : 'One of the workflows'
    if (list === 'steps' && typeof s === 'number') throw new Error(`Step ${s + 1} of ${name} is incomplete.`)
    throw new Error(workflow ? `${name} is incomplete.` : `The ${String(top)} part of this file is incomplete.`)
  }

  for (const w of result.data.workflows) {
    const ids = w.steps.map((s) => s.id)
    if (new Set(ids).size !== ids.length) throw new Error(`Two steps of "${w.name}" have the same id.`)
    const placed = arrange(w.steps)
    if (placed.length !== w.steps.length) {
      const lostStep = w.steps.find((s) => !placed.includes(s))!
      throw new Error(`"${lostStep.name}" in "${w.name}" is in a branch that is not in the file.`)
    }
    w.steps = placed
    // The app only writes the links for people who read the file. Where a step runs comes from "in".
    if (w.links.length && JSON.stringify(w.links) !== JSON.stringify(links(w.steps))) {
      throw new Error(`The links of "${w.name}" do not fit its steps. Say with "in" which branch a step is in, or leave out "links".`)
    }
    const lost = aiSteps(w).find((s) => s.connection && !result.data.connections.some((c) => c.id === s.connection))
    if (lost) throw new Error(`"${lost.name}" uses a connection that is not in the file.`)
    const find = (id: string | null | undefined): FileAi | undefined => aiSteps(w).find((s) => s.id === id)
    const astray = aiSteps(w).find((s) => s.onFail && !(find(s.onFail.goTo) && canGoBack(w.steps, s, find(s.onFail.goTo)!)))
    if (astray) throw new Error(`"${astray.name}" goes back to a step that does not come before it.`)
    const unanswered = w.steps.find((s) => s.type === 'condition' && s.decides && !(find(s.decides) && comesBefore(w.steps, find(s.decides)!, s)))
    if (unanswered) throw new Error(`"${unanswered.name}" gets its answer from a step that does not come before it.`)
  }
  for (const { name, files } of [...result.data.skills, ...result.data.workflows.flatMap((w) => w.ownSkills)]) {
    const main = files['SKILL.md']
    const problem = typeof main === 'string' ? readSkill(main).problem : 'It has no SKILL.md file.'
    if (problem) throw new Error(`The skill "${name}" in this file cannot be used. ${problem}`)
    if (!Object.keys(files).every(isSafePath)) throw new Error(`The skill "${name}" in this file has a file with a name that is not safe.`)
  }
  return result.data
}

type FileAi = z.infer<typeof FileAiStep>
const aiSteps = (w: Bundle['workflows'][number]): FileAi[] => w.steps.filter((s) => s.type === 'ai')

/** The connections a file really needs. A file with everything also brings the unused ones. */
function needed(bundle: Bundle): Bundle['connections'] {
  const used = new Set(bundle.workflows.flatMap((w) => aiSteps(w).map((s) => s.connection)))
  return bundle.connections.filter((c) => bundle.general || used.has(c.id))
}

const isProvider = (name: string): name is Provider => Provider.safeParse(name).success

function safeAddress(address: string | undefined): string {
  try {
    return cleanAddress(address || DEFAULT_ADDRESS)
  } catch {
    return DEFAULT_ADDRESS
  }
}

/**
 * The rule a tool gets from a file. The file may come from anyone, so only tools that are known to read keep "allow".
 * `known` says whether a tool only reads.
 */
const importedRule = (ref: string, rule: string | undefined, known: (ref: string) => boolean): 'allow' | 'ask' =>
  rule === 'allow' && known(ref) ? 'allow' : 'ask'

export interface Local {
  workflows: StoredWorkflow[]
  connections: Connection[]
  services: ServiceView[]
  skills: FullSkill[]
  /** Whether a tool only reads. Also knows this for services that are not connected yet. */
  reads(ref: string): boolean
}

type FileSkill = z.infer<typeof FileSkill>
interface Placed extends FileSkill {
  /** Its name in the file. */
  from: string
  /** True when the same skill is already here, so nothing has to be added. */
  here: boolean
}

const sameFiles = (a: SkillFiles, b: SkillFiles): boolean => {
  const text = (files: SkillFiles): string => JSON.stringify(Object.entries(files).sort(([x], [y]) => (x < y ? -1 : 1)))
  return text(a) === text(b)
}

/** Decides what happens to the skills of a file. One that is here already is used as it is. Another one with its name does not change yours. */
function place(brought: FileSkill[], mine: FullSkill[]): Placed[] {
  const taken = mine.map((s) => s.name)
  return brought.map(({ name: from, files }) => {
    const folder = skillNameProblem(from) ? slug(from, 'skill') : from
    // The same file may have been imported before, when the skill got a number.
    const known = mine.find((s) => [from, folder].some((n) => sameName(n, s.name) || sameName(n, s.name.replace(/-\d+$/, ''))) && sameFiles(s.files, files))
    if (known) return { from, name: known.name, files, here: true }
    const name = unique(folder, taken, '-')
    taken.push(name)
    return { from, name, files, here: false }
  })
}

export function previewImport(file: string, bundle: Bundle, { workflows, connections, services, skills, reads }: Local): ImportPreview {
  const steps = bundle.workflows.flatMap(aiSteps)
  const list = (names: string[]): string => [...new Set(names)].join(', ')
  const notes: string[] = []

  const shared = place(bundle.skills, skills.filter((s) => !s.owner))
  const own = bundle.workflows.flatMap((w) => w.ownSkills)
  const added = list([...shared.filter((s) => !s.here).map((s) => (s.name === s.from ? s.name : `${s.from} as ${s.name}`)), ...own.map((s) => s.name)])
  if (added) notes.push(`Adds these skills: ${added}. Read them on the Skills screen before you run, because models follow what they say.`)
  const here = list(shared.filter((s) => s.here).map((s) => s.name))
  if (here) notes.push(`You already have these skills: ${here}.`)
  const programs = list([...bundle.skills, ...own].filter((s) => Object.keys(s.files).some(isProgram)).map((s) => s.name))
  if (programs) notes.push(`These skills come with programs, which this app never runs: ${programs}.`)
  const absent = bundle.workflows.flatMap((w) => {
    const known = [...w.ownSkills, ...bundle.skills, ...skills.filter((s) => !s.owner)].map((s) => s.name)
    return [w, ...aiSteps(w)].flatMap((x) => x.skills).filter((name) => !known.includes(name))
  })
  if (absent.length) notes.push(`Add these on the Skills screen before you run, because the file does not have them: ${list(absent)}.`)
  const refs = steps.flatMap((s) => Object.entries(s.tools))
  const missing = list(refs.filter(([ref]) => !findTool(services, ref).service).map(([ref]) => words(splitRef(ref).service)))
  if (missing) notes.push(`Connect this on the Tools screen before you run: ${missing}.`)
  const reset = list(refs.filter(([ref, rule]) => rule !== importedRule(ref, rule, reads)).map(([ref]) => toolTitle(services, ref)))
  if (reset) notes.push(`These tools can change or send something, so they ask you every time until you allow them: ${reset}.`)
  if (refs.some(([ref]) => splitRef(ref).service === PROJECT)) {
    notes.push('Some steps work in a project folder. Pick it under Start before you run.')
  }
  const scheduled = list(bundle.workflows.filter((w) => w.start.type === 'schedule').map((w) => w.name))
  if (scheduled) notes.push(`Schedules stay off until you turn them on: ${scheduled}.`)

  return {
    file,
    workflows: bundle.workflows.map((w) => ({
      name: w.name,
      steps: w.steps.length,
      exists: workflows.some((x) => sameName(x.name, w.name))
    })),
    connections: needed(bundle).map((c) => {
      const same = connections.filter((x) => x.provider === c.provider)
      const address = c.provider === 'local' ? safeAddress(c.address) : ''
      return {
        id: c.id,
        name: c.name,
        address,
        leavesComputer: address !== '' && !isThisComputer(address),
        match: (same.find((x) => x.signIn === c.signIn) ?? same[0])?.id ?? null,
        canAdd: isProvider(c.provider)
      }
    }),
    general: bundle.general !== undefined,
    notes
  }
}

/** Works out what to save. Changes nothing itself. */
export function applyImport(
  bundle: Bundle,
  choices: ImportChoices,
  { workflows, connections, skills, reads }: Local
): {
  add: Connection[]
  /** Skills for all workflows. */
  skills: FileSkill[]
  /** `skills` only belong to this workflow. */
  save: { replaces: string | null; workflow: Workflow; skills: FileSkill[] }[]
  general: { instructions: string; toolRules: Record<string, Rule> } | null
} {
  const add: Connection[] = []
  const target = new Map<string, string | null>()
  for (const c of needed(bundle)) {
    const choice = choices.connections[c.id] ?? ''
    if (choice === 'new' && isProvider(c.provider)) {
      const all = [...connections, ...add]
      const ways = PROVIDERS[c.provider].signIn.map((s) => s.id)
      const signIn = ways.includes(c.signIn as SignIn) ? (c.signIn as SignIn) : ways[0]!
      const address = signIn === 'url' ? safeAddress(c.address) : c.provider === 'qwen' ? qwenRegion(c.address).address : undefined
      // Only keys can differ. Anything else would be the same connection twice.
      const same = signIn === 'key' ? undefined : all.find((x) => x.provider === c.provider && x.signIn === signIn && x.address === address)
      const name = unique(c.name, all.map((x) => x.name))
      const id = same?.id ?? unique(slug(name, c.provider), all.map((x) => x.id), '-')
      if (!same) add.push({ id, name, provider: c.provider, signIn, ...(address ? { address } : {}), models: [] })
      target.set(c.id, id)
    } else {
      target.set(c.id, connections.some((x) => x.id === choice) ? choice : null)
    }
  }

  const shared = place(bundle.skills, skills.filter((s) => !s.owner))
  const fresh = (all: Placed[]): FileSkill[] => all.filter((s) => !s.here).map(({ name, files }) => ({ name, files }))
  const names = workflows.map((w) => w.name)
  const save = bundle.workflows.map((w, i) => {
    const mine = workflows.find((x) => sameName(x.name, w.name))
    const replaces = mine && choices.replace[i] ? mine.id : null
    const name = replaces ? w.name : unique(w.name, names)
    names.push(name)
    const folder = replaces ? mine!.folder : ''
    const own = place(w.ownSkills, replaces ? skills.filter((s) => s.owner === replaces) : [])
    const skillName = (old: string): string => [...own, ...shared].find((s) => s.from === old)?.name ?? old
    return { replaces, workflow: Workflow.parse({ ...toWorkflow(w, target, reads, skillName), name, folder }), skills: fresh(own) }
  })
  const general = choices.general && bundle.general
  return { add, skills: fresh(shared), save, general: general ? { instructions: general.instructions, toolRules: rulesFrom(general.toolRules, reads) } : null }
}

function rulesFrom(rules: Record<string, string>, reads: (ref: string) => boolean): Record<string, Rule> {
  return Object.fromEntries(
    Object.entries(rules)
      .filter(([, rule]) => Rule.safeParse(rule).success)
      .map(([ref, rule]) => [ref, rule === 'block' ? 'block' : importedRule(ref, rule, reads)])
  )
}

/** Makes a workflow from a template of this app. Its rules are kept, because nobody else can have changed them. */
export function fromTemplate(bundle: Bundle, name: string, connectionFor: (provider: string) => string | null): Workflow {
  const target = new Map(bundle.connections.map((c) => [c.id, connectionFor(c.provider)]))
  return Workflow.parse({ ...toWorkflow(bundle.workflows[0]!, target, () => true), name })
}

/** Gives every step a safe id and file name, because both become names of folders and files here. */
function toWorkflow(
  w: Bundle['workflows'][number],
  target: Map<string, string | null>,
  reads: (ref: string) => boolean,
  skillName: (old: string) => string = (old) => old
): Workflow {
  const ids: string[] = []
  for (const s of w.steps) ids.push(unique(slug(s.name, 'step'), ids, '-'))
  const newId = (old: string | null | undefined): string | null => ids[w.steps.findIndex((s) => s.id === old)] ?? null
  const writes = w.steps.map((s, i) => (s.type !== 'ai' ? '' : fileNameProblem(s.writes) ? `${ids[i]}.md` : s.writes))
  const paths = new Map<string, string>(
    w.steps.flatMap((s, i) =>
      s.type !== 'ai' ? [] : [...[ANSWERS, CHANGES].map((name) => [`${s.id}/${name}`, `${ids[i]}/${name}`] as const), [`${s.id}/${s.writes}`, `${ids[i]}/${writes[i]}`] as const]
    )
  )
  const path = (old: string): string => paths.get(old) ?? old
  const between = (value: number | undefined, low: number, high: number, usual: number): number =>
    value === undefined || Number.isNaN(value) ? usual : Math.min(high, Math.max(low, value))

  const skills = (names: string[]): string[] => [...new Set(names.map(skillName))]
  const start = startOf(w.start)
  const steps = w.steps.map((s, i): Step => {
    const base = { id: ids[i]!, name: s.name, in: s.in && { step: newId(s.in.step)!, branch: s.in.branch } }
    if (s.type === 'approval') return { ...base, type: 'approval', shows: s.shows ? path(s.shows) : null, onReject: newId(s.onReject) }
    if (isBlock(s)) return s.type === 'parallel' ? { ...base, type: s.type, branches: s.branches } : { ...base, type: s.type, branches: s.branches, decides: newId(s.decides) }
    const goTo = newId(s.onFail?.goTo)
    return {
      ...base,
      type: 'ai',
      connection: (s.connection && target.get(s.connection)) || null,
      model: s.model ?? null,
      effort: s.effort ?? null,
      instructions: s.instructions,
      reads: [...new Set(s.reads.map(path))],
      writes: writes[i]!,
      tools: Object.fromEntries(Object.entries(s.tools).map(([ref, rule]) => [ref, importedRule(ref, rule, reads)])),
      skills: skills(s.skills),
      asks: s.asks,
      mayEnd: s.mayEnd && !goTo,
      onFail: goTo ? { goTo, maxTimes: Math.round(between(s.onFail?.maxTimes, 1, 10, DEFAULT_TRIES)) } : null,
      limits: {
        maxMinutes: between(s.limits.maxMinutes, 1, 1440, DEFAULT_LIMITS.maxMinutes),
        maxCostUsd: between(s.limits.maxCostUsd, 0.01, 1000, DEFAULT_LIMITS.maxCostUsd)
      }
    }
  })
  // Someone has to read what is known at the start.
  const first = steps.find(isAi)
  const known = start.type === 'schedule' || start.fields.length > 0
  if (known && first && !steps.some((s) => isAi(s) && s.reads.includes(START_FILE))) first.reads.unshift(START_FILE)
  return { name: w.name, instructions: w.instructions, folder: '', skills: skills(w.skills), memory: w.memory, start, steps }
}

/** A schedule from a file is always off at first. */
function startOf({ type, fields, every, at = '' }: Bundle['workflows'][number]['start']): Start {
  if (type !== 'schedule') return { type: 'manual', fields: fields.map((f) => f.trim().slice(0, 200)).filter(Boolean).slice(0, 10) }
  return { type, every: Every.catch('1 day').parse(every), at: /^([01]\d|2[0-3]):[0-5]\d$/.test(at) ? at : '08:00', since: null }
}
