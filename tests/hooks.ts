import type { Hooks } from '../src/engine/runner'
import type { Change, Decision } from '../src/shared/run'
import type { AiStep } from '../src/shared/workflow'

/** What the engine does for the tools of a step. This one only writes down what happens. */
interface Seen { asked: any[]; changes: Change[]; notices: string[]; logged: [string, any][]; failed: string[]; reading: [string, string][] }
export const watch = (decide: (question: any) => Decision | Promise<Decision> = () => ({ allow: true, always: false })): Hooks & Seen => {
  const seen: Seen = { asked: [], changes: [], notices: [], logged: [], failed: [], reading: [] }
  return Object.assign(seen, {
    signal: new AbortController().signal,
    ask: async (question: any) => (seen.asked.push(question), decide(question)),
    changing: async (title: string, detail: string) => {
      const change: Change = { at: '', title, detail, status: 'sent' }
      seen.changes.push(change)
      return async (status: Change['status']) => void (change.status = status)
    },
    read: (title: string, problem: string) => void seen.reading.push([title, problem]),
    notice: (text: string) => void seen.notices.push(text),
    log: async (event: string, details: any) => void seen.logged.push([event, details]),
    save: async () => {},
    fail: (message: string) => void seen.failed.push(message)
  })
}
export const step = (tools: AiStep['tools'], o: Partial<AiStep> = {}): AiStep => ({
  id: 'build', type: 'ai', name: 'Build', in: null, connection: 'c', model: 'm', effort: null, instructions: 'x', reads: [], writes: 'build.md', tools,
  skills: [], asks: false, mayEnd: false, onFail: null, limits: { maxMinutes: 1, maxCostUsd: 1 }, ...o
})
