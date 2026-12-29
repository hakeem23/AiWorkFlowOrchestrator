import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { call, fails } from './calls'
import { pollutedGrok, realGrok, signInAsPerson, type PollutedGrok } from './fake-grok'

const NO_LIST = expect.stringContaining('Grok did not say which models you can use')
const SIGN_IN = 'Grok did not accept the sign-in. Sign in again on the Models screen, then try again.'

describe.skipIf(!realGrok)('The sign-in of Grok Build, the real program against a fake server', () => {
  let grok: PollutedGrok
  let fake: PollutedGrok['fake']
  let code: PollutedGrok['code']
  /** The sign-in of a person who did it once. */
  let auth = ''
  const file = (): string => join(grok.home, 'auth.json')
  const step = () => call({ model: 'grok-4.7' })
  const signIn = async (signal = new AbortController().signal) => {
    const open = async (): Promise<void> => { throw new Error('Grok Build opens the page itself.') }
    return (await Promise.all([code.check({ open, signal }), signInAsPerson(grok.said)]))[0]
  }
  beforeAll(async () => {
    grok = await pollutedGrok()
    ;({ fake, code } = grok)
    await signIn()
    auth = readFileSync(file(), 'utf8')
  }, 30_000)
  afterAll(() => grok.close())
  beforeEach(() => {
    fake.answer = () => ({})
    fake.signedOut = false
    fake.requests.length = 0
    if (existsSync(grok.home)) writeFileSync(file(), auth)
  })

  it('signs in, lists the models, and forgets the sign-in when asked', async () => {
    const found = await signIn()
    expect(found).toMatchObject({ account: 'Grok account', billing: 'plan' })
    expect(found.models.find((m) => m.id === 'grok-4.7')).toEqual({ id: 'grok-4.7', name: 'Grok 4.7', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high', tools: true })
    expect(JSON.stringify(found)).not.toMatch(/example\.com|fake/)
    expect(await code.check()).toEqual(found)
    await code.signOut!()
    expect(existsSync(grok.home)).toBe(false)
    expect((await fails(code.check())).message).toBe(SIGN_IN)
    const pages = readFileSync(grok.said, 'utf8').split('test://').length
    expect((await fails(code.run(step()))).message).toBe(SIGN_IN)
    // A page must never open in the middle of a run.
    expect(readFileSync(grok.said, 'utf8').split('test://').length).toBe(pages)
    writeFileSync(file(), auth)
  }, 30_000)
  it('renews an old sign-in, also when three steps start in the same moment', async () => {
    writeFileSync(file(), auth.replace(/"expires_at": "[^"]+"/, '"expires_at": "2026-01-01T00:00:00Z"'))
    expect(await Promise.all([1, 2, 3].map(() => code.run(step())))).toEqual(Array(3).fill('Hello from the fake model.'))
    expect(fake.requests.filter((r) => r.path === '/grok-login/token')).toHaveLength(1)
    auth = readFileSync(file(), 'utf8')
  }, 30_000)
  it('says so when the sign-in was taken back, and opens no page for it', async () => {
    fake.signedOut = true
    const pages = readFileSync(grok.said, 'utf8').split('test://').length
    const [check, run] = await Promise.all([fails(code.check()), fails(code.run(step()))])
    expect([check.message, run.message]).toEqual([NO_LIST, NO_LIST])
    expect(readFileSync(grok.said, 'utf8').split('test://').length).toBe(pages)
  }, 60_000)
  it('keeps the old sign-in when the person does not finish a new one', async () => {
    const control = new AbortController()
    setTimeout(() => control.abort(new Error('Stopped.')), 3500)
    await expect(code.check({ open: async () => {}, signal: control.signal })).rejects.toThrow('Stopped.')
    expect(await code.check()).toMatchObject({ account: 'Grok account' })
  }, 30_000)
})
