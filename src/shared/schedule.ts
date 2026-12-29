import { z } from 'zod'

export const Every = z.enum(['5 minutes', '15 minutes', '1 hour', '1 day'])
export type Every = z.infer<typeof Every>

/** When a workflow starts by itself. */
export interface Timing {
  every: Every
  /** The time of day, such as "08:00". Only used for "1 day". */
  at: string
}

/** How a schedule that is on is doing. */
export interface ScheduleView {
  /** When it starts next, or null while it waits for something. */
  next: string | null
  /** Why it did not start, or ''. */
  problem: string
}

const MINUTES = { '5 minutes': 5, '15 minutes': 15, '1 hour': 60 }

/** The first time after `after` at which it starts. Short times follow the clock, for example 09:00, 09:15 and 09:30. */
export function nextStart({ every, at }: Timing, after: Date): Date {
  const next = new Date(after)
  if (every !== '1 day') {
    const step = MINUTES[every]
    next.setMinutes((Math.floor(next.getMinutes() / step) + 1) * step, 0, 0)
    return next
  }
  const [hours, minutes] = at.split(':').map(Number)
  next.setHours(hours!, minutes!, 0, 0)
  if (next <= after) next.setDate(next.getDate() + 1)
  return next
}

/** For example "every 15 minutes" or "every day at 08:00". */
export const timingText = ({ every, at }: Timing): string =>
  every === '1 day' ? `every day at ${at}` : every === '1 hour' ? 'every hour' : `every ${every}`

const day = new Intl.DateTimeFormat('en-GB', { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' })
const time = new Intl.DateTimeFormat('en-GB', { hour: '2-digit', minute: '2-digit' })

/** For example "Monday, 28 December 2026, 09:30 (UTC+03:00)". Says the day in words, so that no model mixes up day and month. */
export function fullTime(date: Date): string {
  const offset = -date.getTimezoneOffset()
  const two = (n: number): string => String(Math.floor(n)).padStart(2, '0')
  const zone = `UTC${offset < 0 ? '-' : '+'}${two(Math.abs(offset) / 60)}:${two(Math.abs(offset) % 60)}`
  return `${day.format(date).replace(/^(\p{L}+),? /u, '$1, ')}, ${time.format(date)} (${zone})`
}

const DAY = 24 * 60 * 60_000

/** The first file of a run that has a schedule. It tells the steps since when they have to look for something new. */
export function timesText(now: Date, last: Date | null, bySchedule: boolean): string {
  const since = last ?? new Date(now.getTime() - DAY)
  return [
    '## This run',
    `${fullTime(now)}\nStarted by the ${bySchedule ? 'schedule' : 'person'}.`,
    '## Look for what is new since',
    `${fullTime(since)}\nThe same time in UTC: ${since.toISOString().replace(/\.\d+/, '')}\n` +
      `In seconds, for search tools that want that: ${Math.floor(since.getTime() / 1000)}\n` +
      (last ? 'The last complete run started at this time.' : 'There was no complete run yet, so this is 24 hours ago.')
  ].join('\n\n') + '\n'
}
