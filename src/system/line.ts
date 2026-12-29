import type { startProgram } from './programs'

type Told = (method: string, params: any) => void
type Asked = (method: string, params: any) => Promise<object>

/** A running program that talks back. Both sides send JSON, one message on each line. */
export interface Line {
  ask(method: string, params?: object): Promise<any>
  tell(method: string, params?: object): void
  /** Waits for one message. */
  next(method: string, fits: (params: any) => boolean): Promise<any>
  /** Sets who hears what the program says, who answers what it asks, and who has to know when it is gone too early. */
  listen(told: Told, asked: Asked, gone: (error: Error) => void): void
  end(done?: boolean): Promise<void>
}

export interface Failed {
  code: number
  message: string
  data?: any
}

/** `refused` turns an error of the program into one for the person, and `ended` does that when it stopped by itself. */
export function openLine(
  program: ReturnType<typeof startProgram>,
  signal: AbortSignal,
  { refused, ended }: { refused(error: Failed): Error; ended(errors: string, started: boolean): Error }
): Line {
  const open = new Map<number, PromiseWithResolvers<any>>()
  const awaited = new Set<{ method: string; fits: (params: any) => boolean; answer: PromiseWithResolvers<any> }>()
  let on: { told: Told; asked: Asked; gone: (error: Error) => void } | undefined
  let over: Error | undefined
  let count = 0
  const send = (message: object): void => void program.child.stdin!.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const promise = (): PromiseWithResolvers<any> => {
    const one = Promise.withResolvers<any>()
    one.promise.catch(() => {}) // Whoever waits for it gets the error. It must not end the app when nobody does any more.
    if (over) one.reject(over)
    return one
  }
  const answer = async (id: unknown, method: string, params: unknown): Promise<void> => {
    try {
      if (!on) throw new Error('This app does not offer that.')
      send({ id, result: await on.asked(method, params) })
    } catch (error) {
      send({ id, error: { code: -32601, message: (error as Error).message } })
    }
  }
  void (async () => {
    try {
      for await (const { id, method, params, result, error } of program.events) {
        if (method === undefined) {
          const one = open.get(id)
          open.delete(id)
          if (error) one?.reject(refused(error))
          else one?.resolve(result)
        } else if (id !== undefined) void answer(id, method, params)
        else {
          for (const one of awaited) if (one.method === method && one.fits(params)) awaited.delete(one) && one.answer.resolve(params)
          on?.told(method, params)
        }
      }
      over = signal.aborted ? signal.reason : ended(program.errors(), program.started())
    } catch (error) {
      over = error as Error
    }
    for (const one of [...open.values(), ...[...awaited].map((a) => a.answer)]) one.reject(over)
    on?.gone(over!)
  })()
  return {
    ask(method, params) {
      const one = promise()
      open.set(++count, one)
      send({ id: count, method, params })
      return one.promise
    },
    tell: (method, params) => send({ method, params }),
    next(method, fits) {
      const one = promise()
      awaited.add({ method, fits, answer: one })
      return one.promise
    },
    listen(told, asked, gone) {
      on = { told, asked, gone }
      if (over) gone(over)
    },
    end: program.end
  }
}

const turns = new Map<string, Promise<unknown>>()

/**
 * Does this after everything else that was asked for with the same name. Steps in branches start in the same moment, and
 * an old sign-in can only be renewed once. So one after the other has a look at it, and only then they go on side by side.
 */
export function inTurn<T>(name: string, work: () => Promise<T>): Promise<T> {
  const next = (turns.get(name) ?? Promise.resolve()).catch(() => {}).then(work)
  turns.set(name, next)
  void next.catch(() => {}).finally(() => turns.get(name) === next && turns.delete(name))
  return next
}

/** What a program printed, without the colors for a terminal. */
export const lastWords = (errors: string): string => errors.replace(/\x1b\[[\d;]*m/g, '').trim().slice(-300)
