import { expect, it } from 'vitest'
import { layout, type Box } from '../src/renderer/layout'
import { around, inPlace, isBlock } from '../src/shared/flow'
import { dice, randomPlan, workflowOf } from './flows'

it('gives everything in the diagram a place of its own, in 500 random workflows', () => {
  const random = dice(7)
  let nested = 0
  for (let n = 0; n < 500; n++) {
    const { steps } = workflowOf(randomPlan(random))
    const plan = layout(steps)
    expect(plan.steps.size).toBe(steps.length)
    const joins = [...plan.joins].map(([id, { x, y }]): [string, Box] => [`end of ${id}`, { x, y, width: 0, height: 0 }])
    const boxes: [string, Box][] = [...plan.steps, ...[...plan.labels].flatMap(([id, all]) => all.map((box, i): [string, Box] => [`${id} ${i}`, box])), ...joins]
    for (const [i, [a, p]] of boxes.entries()) {
      expect(Math.abs(p.x) <= plan.width / 2 && Math.abs(p.x + p.width) <= plan.width / 2, `${a} is inside`).toBe(true)
      expect(p.y + p.height < plan.bottom, `${a} is above the end`).toBe(true)
      for (const [b, q] of boxes.slice(i + 1)) {
        const apart = p.x + p.width < q.x || q.x + q.width < p.x || p.y + p.height < q.y || q.y + q.height < p.y
        expect(apart, `${a} and ${b} in ${n}`).toBe(true)
      }
    }
    // A step is below everything it waits for.
    for (const step of steps) {
      const siblings = inPlace(steps, step.in)
      const before = siblings[siblings.indexOf(step) - 1]
      const top = !before ? 0 : isBlock(before) ? plan.joins.get(before.id)!.y : plan.steps.get(before.id)!.y + plan.steps.get(before.id)!.height
      expect(plan.steps.get(step.id)!.y).toBeGreaterThan(top)
      for (const place of around(steps, step)) expect(plan.right.get(place.step)!).toBeGreaterThanOrEqual(plan.right.get(step.id)!)
      nested = Math.max(nested, around(steps, step).length)
    }
  }
  expect(nested).toBeGreaterThan(1)
})
