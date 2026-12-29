import { around, isBlock } from '../shared/flow'
import { isStuck, type AiState, type Run, type StepState, type Suggestion } from '../shared/run'

const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })
const date = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })

/** For example "Today, 09:30". */
export function when(iso: string, now = new Date()): string {
  const at = new Date(iso)
  const midnight = (d: Date): number => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime()
  const days = Math.round((midnight(now) - midnight(at)) / 86_400_000)
  return `${days === 0 ? 'Today' : days === 1 ? 'Yesterday' : days === -1 ? 'Tomorrow' : date.format(at)}, ${time.format(at)}`
}

/** For example "1 min 20 s". */
export function took(from: string, to: string | number): string {
  const seconds = Math.max(0, Math.round((new Date(to).getTime() - new Date(from).getTime()) / 1000))
  const [hours, minutes] = [Math.floor(seconds / 3600), Math.floor((seconds % 3600) / 60)]
  if (hours) return `${hours} h ${minutes} min`
  return minutes ? `${minutes} min ${seconds % 60} s` : `${seconds} s`
}

/** For example "1 step" or "3 steps". */
export const many = (count: number, word: string, plural = `${word}s`): string => `${count} ${count === 1 ? word : plural}`

/** For example "A, B and C". */
export const listed = (names: string[]): string => [names.slice(0, -1).join(', '), names.at(-1)].filter(Boolean).join(' and ')

const dollars = (n: number): string => (n < 0.01 ? 'under $0.01' : `about $${n.toFixed(2)}`)

/** What a step has cost so far, also when it failed. */
export function cost(step: AiState): string {
  if (step.status !== 'done' && !step.inputTokens && !step.outputTokens) return ''
  if (step.billing === 'plan') return 'in your plan'
  if (step.billing === 'free') return 'free'
  if (step.costUsd != null) return dollars(step.costUsd)
  return `${((step.inputTokens ?? 0) + (step.outputTokens ?? 0)).toLocaleString('en')} tokens`
}

/** What the paid steps of a run cost together, or '' when nothing was paid per use. */
export function totalCost(run: Run): string {
  const paid = run.steps.filter((s) => s.type === 'ai').filter((s) => s.billing === 'usage' && s.costUsd != null)
  return paid.length ? `Cost: ${dollars(paid.reduce((sum, s) => sum + s.costUsd!, 0))}` : ''
}

export const RUN_LABEL: Record<Run['status'], string> = {
  running: 'Running',
  waiting: 'Waiting for you',
  failed: 'Failed',
  stopped: 'Stopped',
  done: 'Done'
}
export const runLabel = (run: Run, status: Run['status']): string => (run.idle && status === 'done' ? 'Nothing to do' : RUN_LABEL[status])
export const STEP_LABEL: Record<StepState['status'], string> = {
  pending: 'Not started',
  running: 'Running',
  waiting: 'Waiting for you',
  done: 'Done',
  failed: 'Failed',
  skipped: 'Skipped',
  stopped: 'Stopped'
}

/** What to show for a step. A step with branches in a run that stands still shows why its branches do not go on. */
export function shownStatus(run: Run, step: StepState): StepState['status'] {
  if (!isBlock(step) || step.status !== 'running' || run.status === 'running') return step.status
  return run.steps.find((s) => isStuck(s) && around(run.steps, s).some((place) => place.step === step.id))?.status ?? step.status
}

/** What the steps of a run want to remember, and nobody has answered yet. */
export const openSuggestions = (run: Run): Suggestion[] => run.suggestions.filter((s) => s.status === 'open')

// Characters that nobody can see. Some turn the order of the letters around, so that a text looks like another one.
const HIDDEN = /[\u00ad\u061c\u180e\u200b\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\u{e0000}-\u{e007f}]/gu
// These have a use in many languages and in emojis, but not inside of an address or a link.
const IN_WORDS = /(?<=[\w.@/-])[\u200c-\u200f]+(?=[\w.@/-])/g

/** Shows hidden characters by their number, such as "[U+202E]", so that the person knows what they allow. */
export function visible(text: string): string {
  const number = (c: string): string => `[U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, '0')}]`
  return text.replace(HIDDEN, number).replace(IN_WORDS, (all) => [...all].map(number).join(''))
}
