import type { Api, Bridge, Events } from '../shared/api'

declare global {
  interface Window {
    app: Bridge
  }
}

export const MAC = navigator.userAgent.includes('Macintosh')
export const SYSTEM = MAC ? 'macOS' : 'Windows'
/** Where the icon of the app is while its window is closed. */
export const BAR = MAC ? 'in the menu bar' : 'next to the clock'

/** Asks the app to do something. Throws an Error whose message is meant for the person. */
export async function call<K extends keyof Api>(name: K, ...args: Parameters<Api[K]>): Promise<Awaited<ReturnType<Api[K]>>> {
  const answer = await window.app.call(name, args)
  if ('error' in answer) throw new Error(answer.error)
  return answer.value as Awaited<ReturnType<Api[K]>>
}

export const on = <K extends keyof Events>(event: K, listener: (data: Events[K]) => void): void =>
  window.app.on(event, listener as (data: unknown) => void)

// Saving: a moment after the last change, or at once when something needs the newest version.

const waiting = new Map<string, () => Promise<unknown>>()
let timer: number | undefined
let last: Promise<boolean> = Promise.resolve(true)
let busy = 0
let onProblem = (_message: string): void => {}

export const whenSaveFails = (listener: (message: string) => void): void => {
  onProblem = listener
}

/** A later change to the same `key` replaces an earlier one that was not saved yet. */
export function saveSoon(key: string, work: () => Promise<unknown>): void {
  waiting.set(key, work)
  clearTimeout(timer)
  timer = window.setTimeout(() => void saveNow(), 400)
}

/** Returns whether everything could be saved. */
export function saveNow(): Promise<boolean> {
  clearTimeout(timer)
  const works = [...waiting.values()]
  waiting.clear()
  busy++
  last = last.then(async () => {
    let saved = true
    for (const work of works) {
      await work().catch((error: Error) => {
        saved = false
        onProblem(`Your last change could not be saved. ${error.message}`)
      })
    }
    busy--
    return saved
  })
  return last
}

export const isSaved = (): boolean => !waiting.size && !busy
