import { inPlace, isBlock, type Place } from '../shared/flow'
import { isAi, type Step } from '../shared/workflow'

// Works out where everything in the diagram goes. The main line is centered on x = 0. Branches are lanes next to each other below
// their block, and meet again in one point.

export const HEIGHT = { start: 36, step: 66, more: 88, block: 56, label: 26, end: 24 }
/** Below everything that can be followed by a new step: room for its + button and an arrow. */
export const GAP = 46
/** Between a block and the names of its branches. */
export const SPLIT = 30
/** Between two lanes. The arrows that lead back go through here. */
const BETWEEN = 44
const MAIN = 330
const LANE = 240

export interface Box {
  /** The left side. */
  x: number
  y: number
  width: number
  height: number
}

export interface Layout {
  /** The box of each step, by id. */
  steps: Map<string, Box>
  /** The names of the branches of each block, in their order. */
  labels: Map<string, Box[]>
  /** The point where the branches of each block meet again. */
  joins: Map<string, { x: number; y: number }>
  /** How far each step reaches to the right, together with everything in its branches. */
  right: Map<string, number>
  width: number
  /** Where the end goes. */
  bottom: number
}

const heightOf = (step: Step): number => (isBlock(step) ? HEIGHT.block : isAi(step) && (step.onFail || step.mayEnd) ? HEIGHT.more : HEIGHT.step)

export function layout(steps: Step[]): Layout {
  const all: Layout = { steps: new Map(), labels: new Map(), joins: new Map(), right: new Map(), width: 0, bottom: 0 }
  const lanes = (step: Step): number[] => (isBlock(step) ? step.branches.map((branch) => Math.max(LANE, widthOf({ step: step.id, branch }))) : [])
  const total = (widths: number[]): number => widths.reduce((sum, w) => sum + w, 0) + BETWEEN * (widths.length - 1)
  const widthOf = (place: Place): number =>
    Math.max(0, ...inPlace(steps, place).map((s) => (isBlock(s) ? total(lanes(s)) : place ? LANE : MAIN)))

  /** Puts the steps of one place below each other, and returns where the next one would go. */
  function put(place: Place, middle: number, top: number): number {
    for (const step of inPlace(steps, place)) {
      const width = isBlock(step) || place ? LANE : MAIN
      const height = heightOf(step)
      all.steps.set(step.id, { x: middle - width / 2, y: top, width, height })
      all.right.set(step.id, middle + width / 2)
      top += height
      if (isBlock(step)) {
        const widths = lanes(step)
        let x = middle - total(widths) / 2
        all.right.set(step.id, middle + total(widths) / 2)
        const labels = widths.map((width, i) => {
          const box = { x, y: top + SPLIT, width, height: HEIGHT.label }
          x += width + BETWEEN
          return { box, end: put({ step: step.id, branch: step.branches[i]! }, box.x + width / 2, box.y + box.height + GAP) }
        })
        all.labels.set(step.id, labels.map((l) => l.box))
        top = Math.max(...labels.map((l) => l.end))
        all.joins.set(step.id, { x: middle, y: top })
      }
      top += GAP
    }
    return top
  }
  all.bottom = put(null, 0, HEIGHT.start + GAP)
  all.width = Math.max(MAIN, widthOf(null))
  return all
}
