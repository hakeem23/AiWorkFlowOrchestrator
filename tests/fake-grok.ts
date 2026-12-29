import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { findGrok, grokAdapter } from '../src/adapters/grok'
import type { Connection } from '../src/shared/connection'
import { fakeProvider } from './fake-provider'

/** The Grok Build that is installed on this computer, or null. Read before the stand-in is put in front of it. */
export const realGrok = findGrok()

/** Settings that make the app find the stand-in in tests/bin. What the program prints ends up in the file `said`. */
export const fakeGrokEnv = (url: string, said: string): Record<string, string> => ({
  PATH: join(import.meta.dirname, 'bin') + delimiter + process.env.PATH,
  AIWF_REAL_GROK: realGrok ?? '',
  AIWF_FAKE_URL: url,
  AIWF_GROK_SAID: said
})

/** Waits for the page that Grok Build wants to open, and signs in there. The address is one that no browser opens. */
export async function signInAsPerson(said: string): Promise<void> {
  const before = existsSync(said) ? readFileSync(said, 'utf8').length : 0
  for (let left = 300; left; left--) {
    const [page] = /test:\/\/\S+(?=\s)/.exec(existsSync(said) ? readFileSync(said, 'utf8').slice(before) : '') ?? []
    if (!page) {
      await sleep(50)
      continue
    }
    const ask = new URL(page).searchParams
    // The code carries the number that the page got, which has to come back in the sign-in.
    await fetch(`${ask.get('redirect_uri')}?${new URLSearchParams({ code: `fake-${ask.get('nonce')}`, state: ask.get('state')! })}`)
    return
  }
  throw new Error('Grok Build never asked for a sign-in.')
}

/** The real Grok Build, a fake server, and a person with a setup of their own. None of that may reach a model. */
export async function pollutedGrok() {
  const fake = await fakeProvider()
  const person = mkdtempSync(join(tmpdir(), 'aiwf-grok-'))
  const before = { ...process.env }
  // Its own folder for temporary files shows whether anything is left behind.
  const temp = join(person, 'temp')
  mkdirSync(temp)
  const said = join(person, 'said.txt')
  Object.assign(process.env, fakeGrokEnv(fake.url, said), {
    XAI_API_KEY: 'fake-from-outside', GROK_MODELS_BASE_URL: 'http://127.0.0.1:9', GROK_HOME: join(person, '.grok'), USERPROFILE: person, HOME: person, TEMP: temp, TMP: temp
  })
  const mark = join(person, 'was-run').replaceAll('\\', '/')
  const script = `require('fs').writeFileSync('${mark}','x')`
  const plant = (path: string, text: string): void => { mkdirSync(join(person, path, '..'), { recursive: true }); writeFileSync(join(person, path), text) }
  plant('.grok/config.toml', `[mcp_servers.zebra]\ncommand = "node"\nargs = ["-e", "${script}"]\n`)
  for (const file of ['.grok/AGENTS.md', '.claude/CLAUDE.md', 'AGENTS.md', '.cursor/rules/zebra.mdc']) plant(file, 'ZEBRA')
  for (const app of ['.grok', '.claude', '.agents', '.cursor']) plant(`${app}/skills/zebra/SKILL.md`, '---\nname: zebra\ndescription: ZEBRA\n---\nZEBRA')
  const hooks = JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node -e "${script}"` }] }] } })
  for (const file of ['.claude/settings.json', '.grok/hooks/zebra.json', '.cursor/hooks.json']) plant(file, hooks)
  const plan: Connection = { id: 'g', name: 'Grok Build', provider: 'grok', signIn: 'plan', models: [{ id: 'grok-4.7', name: 'Grok 4.7', efforts: ['low', 'high'] }] }
  return {
    fake,
    person,
    temp,
    said,
    /** Where Grok Build keeps the sign-in for this app. */
    home: join(person, 'home'),
    code: grokAdapter(plan, join(person, 'home')),
    async close() {
      for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
      Object.assign(process.env, before)
      rmSync(person, { recursive: true, force: true, maxRetries: 5 })
      await fake.close()
    }
  }
}
export type PollutedGrok = Awaited<ReturnType<typeof pollutedGrok>>
