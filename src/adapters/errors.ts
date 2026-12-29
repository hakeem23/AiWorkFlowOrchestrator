import { StepError } from '../engine/runner'
import { SYSTEM } from '../system/computer'

/** Turns an error of a provider into something the person can act on. `key` never appears in it. */
export function explainStatus(provider: string, status: number, said: string, model: string, key: string): StepError {
  const detail = said ? ` It said: ${key ? said.replaceAll(key, '***') : said}` : ''
  // Not every provider uses the number that is meant for this.
  if (status === 401 || /^(incorrect|invalid) api.key/i.test(said)) return new StepError(`${provider} did not accept the API key. Check it on the Models screen.`)
  if (status === 404 && model) return new StepError(`${provider} has no model called ${model}.${detail}`)
  if (status === 429) return new StepError(`${provider} is limiting how much you can send right now.${detail}`, true)
  if (status >= 500) return new StepError(`${provider} has a problem right now (error ${status}).`, true)
  return new StepError(`${provider} refused the request (error ${status}).${detail}`)
}

/** For a connection that never opened or broke halfway. */
export const lost = (provider: string, hint = ''): StepError => new StepError(`Could not reach ${provider}, or the connection broke.${hint}`, true)
export const notStarted = (program: string, said: string): StepError => new StepError(`${SYSTEM} could not start ${program}. It said: ${said}`, true)
export const late = (provider: string): StepError => new StepError(`${provider} did not answer in time.`, true)
export const declined = (model: string): StepError =>
  new StepError(`${model} declined to do this step. Change the instructions or pick another model.`)
