import { spots, type Place, type Spot } from '../src/shared/flow'
import { addBranch, addStep, editStep, matchIdToName, renameBranch, setType, type Block, type Workflow } from '../src/shared/workflow'

export const PICK = { connection: 'c', model: 'm', effort: 'low' }

/** The place behind the last step that is in no branch. */
export const atEnd = (w: Workflow): Spot => spots(w.steps).findLast((s) => s.in === null)!

/** Steps by name. A name that starts with "Approve" makes an approval. */
export type Plan = (string | Branched)[]
export interface Branched {
  type: 'parallel' | 'condition'
  name: string
  /** The step that answers the question. By default the one before it. */
  decides?: string | null
  branches: Record<string, Plan>
}
export const parallel = (name: string, branches: Record<string, Plan>): Branched => ({ type: 'parallel', name, branches })
export const condition = (name: string, branches: Record<string, Plan>, decides?: string | null): Branched => ({ type: 'condition', name, branches, decides })

/** Builds a workflow with the same functions as the screens, so the steps read what they read by default. */
export function workflowOf(plan: Plan): Workflow {
  let w: Workflow = { name: 'W', instructions: '', folder: '', skills: [], memory: false, start: { type: 'manual', fields: ['Ticket'] }, steps: [] }
  const put = (plan: Plan, place: Place): void => {
    let after: string | null = null
    for (const item of plan) {
      const block = typeof item === 'string' ? null : item
      const name = typeof item === 'string' ? item : item.name
      const type = block?.type ?? (name.startsWith('Approve') ? 'approval' : 'ai')
      const added = addStep(w, { in: place, after }, PICK)
      const typed = setType(added.workflow, added.id, type, PICK)
      const named = matchIdToName(editStep(typed, added.id, type === 'ai' ? { name, instructions: `Do ${name}` } : { name }), added.id)
      const id = (after = named.id)
      w = named.workflow
      if (block?.decides !== undefined) w = editStep(w, id, { decides: block.decides })
      const now = (): string[] => (w.steps.find((s) => s.id === id) as Block).branches
      Object.entries(block?.branches ?? {}).forEach(([branch, inner], i) => {
        if (i >= now().length) w = addBranch(w, id)
        w = renameBranch(w, id, now()[i]!, branch)
        put(inner, { step: id, branch })
      })
    }
  }
  put(plan, null)
  return w
}

/** Always the same numbers for the same seed, so that a test that fails can be run again. Returns 0 up to n - 1. */
export function dice(seed: number): (n: number) => number {
  return (n) => {
    seed = (seed + 0x6d2b79f5) | 0
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed)
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x
    return ((x ^ (x >>> 14)) >>> 0) % n
  }
}

/** Any mix of steps, approvals, branches and conditions. The first step is always one of a model. */
export function randomPlan(random: (n: number) => number): Plan {
  let count = 0
  const plan = (deep: number): Plan =>
    Array.from({ length: count > 14 ? 1 : (deep ? 1 : 3) + random(3) }, () => {
      const kind = count === 0 || count > 14 ? 9 : random(10)
      const name = `S${++count}`
      if (kind > 4 || deep > 2) return kind === 5 ? `Approve ${name}` : name
      const branches = Object.fromEntries((kind < 2 ? ['Yes', 'No'] : ['Left', 'Right', 'Third'].slice(0, 2 + random(2))).map((b) => [b, plan(deep + 1)]))
      // One answer of a condition may lead straight on.
      if (kind === 0) branches.No = []
      return kind < 2 ? condition(name, branches, random(3) ? undefined : null) : parallel(name, branches)
    })
  return plan(0)
}
