import { z } from 'zod'

// Steps are one list in reading order. A step inside a branch says where it is with `in`. A block is a step that has branches:
// "parallel" runs all of them at the same time, and "condition" runs only one. The step after a block waits for all of it.
// Everything here works for the steps of a workflow and for the steps of a run.

export const MAX_BRANCHES = 6

/** Two names with the same letters and digits count as the same branch, because a model may write "yes" or "Yes!". */
export const branchKey = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim()

export const Branches = z
  .array(z.string().trim().max(60).refine(branchKey, { message: 'A branch needs a name with letters or digits.' }))
  .min(2)
  .max(MAX_BRANCHES)
  .refine((names) => new Set(names.map(branchKey)).size === names.length, { message: 'Two branches have the same name.' })

/** The branch that a step is in, or null in the main line. */
export const In = z.object({ step: z.string(), branch: z.string().trim() }).nullable().default(null)
export type Place = z.infer<typeof In>
type Branch = NonNullable<Place>

export interface Placed {
  id: string
  type: string
  in: Place
  branches?: string[]
}

export const isBlock = <T extends Placed>(step: T): step is T & { type: 'parallel' | 'condition'; branches: string[] } => step.branches !== undefined

export const samePlace = (a: Place, b: Place): boolean => a?.step === b?.step && a?.branch === b?.branch

/** The steps that are directly in a branch or in the main line, without those inside their branches. */
export const inPlace = <T extends Placed>(steps: T[], place: Place): T[] => steps.filter((s) => samePlace(s.in, place))

/** All branches around a step, the closest one first. */
export function around(steps: Placed[], step: Placed): Branch[] {
  const found: Branch[] = []
  for (let place = step.in; place && found.length <= steps.length; ) {
    found.push(place)
    const { step: id } = place
    place = steps.find((s) => s.id === id)?.in ?? null
  }
  return found
}

/** Every step inside a branch, at any depth. */
export const inside = <T extends Placed>(steps: T[], place: Branch): T[] => steps.filter((s) => around(steps, s).some((p) => samePlace(p, place)))

/** Puts the steps in reading order: each block, then its branches one after the other. Leaves out steps in a branch that does not exist. */
export function arrange<T extends Placed>(steps: T[]): T[] {
  const lay = (place: Place): T[] =>
    inPlace(steps, place).flatMap((step) => [step, ...(step.branches ?? []).flatMap((branch) => lay({ step: step.id, branch }))])
  return lay(null)
}

/** Whether `a` comes before `b`. Steps in two branches of the same block never wait for each other, so neither comes first. */
export function comesBefore(steps: Placed[], a: Placed, b: Placed): boolean {
  if (steps.indexOf(a) >= steps.indexOf(b)) return false
  const places = around(steps, b)
  return !around(steps, a).some((p) => places.some((q) => q.step === p.step && q.branch !== p.branch))
}

/**
 * Whether a step can send the run back to an earlier one. It cannot leave a branch that runs next to others, because those may
 * still be busy. And it cannot go into the branch of a condition, because that one may not have been chosen.
 */
export function canGoBack(steps: Placed[], from: Placed, to: Placed): boolean {
  const [left, entered] = [around(steps, from), around(steps, to)]
  const outside = (places: Branch[], others: Branch[], type: string): boolean =>
    places.some((p) => !others.some((o) => samePlace(o, p)) && steps.find((s) => s.id === p.step)?.type === type)
  return comesBefore(steps, to, from) && !outside(left, entered, 'parallel') && !outside(entered, left, 'condition')
}

/** The branch that runs next to others and has this step in it, or null when nothing runs next to it. */
export const lineOf = (steps: Placed[], step: Placed): Place =>
  around(steps, step).find((p) => steps.find((s) => s.id === p.step)?.type === 'parallel') ?? null

/** The steps that start as soon as this one is over. A block counts as one step. */
export function following<T extends Placed>(steps: T[], step: T): T | null {
  const siblings = inPlace(steps, step.in)
  const next = siblings[siblings.indexOf(step) + 1]
  const block = steps.find((s) => s.id === step.in?.step)
  return next ?? (block ? following(steps, block) : null)
}

/** A gap where a step can go: after another step, or at the start of a branch or of the main line. */
export interface Spot {
  in: Place
  after: string | null
}

/** All gaps in reading order. */
export function spots(steps: Placed[], place: Place = null): Spot[] {
  const within = (step: Placed): Spot[] => (step.branches ?? []).flatMap((branch) => spots(steps, { step: step.id, branch }))
  return [{ in: place, after: null }, ...inPlace(steps, place).flatMap((step) => [...within(step), { in: place, after: step.id }])]
}

export function insertAt<T extends Placed>(steps: T[], spot: Spot, step: T): T[] {
  const index = steps.findIndex((s) => s.id === (spot.after ?? spot.in?.step))
  return arrange(steps.toSpliced(index + 1, 0, { ...step, in: spot.in }))
}

/** Which step starts after which. `when` is the answer that leads there. */
export function links(steps: Placed[]): { from: string; to: string; when?: string }[] {
  const firsts = (step: Placed | null): Placed[] => (step ? [step] : [])
  return steps.flatMap((step) => {
    if (!isBlock(step)) {
      return firsts(following(steps, step)).map((to) => ({ from: step.id, to: to.id }))
    }
    return step.branches.flatMap((branch) => {
      const first = inPlace(steps, { step: step.id, branch })[0] ?? following(steps, step)
      return firsts(first).map((to) => ({ from: step.id, to: to.id, ...(step.type === 'condition' ? { when: branch } : {}) }))
    })
  })
}
