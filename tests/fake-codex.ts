import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { codexAdapter, findCodex } from '../src/adapters/codex'
import { openaiAdapter } from '../src/adapters/openai'
import type { Connection } from '../src/shared/connection'
import { fakeProvider, fakeSignIn } from './fake-provider'

/** The Codex that is installed on this computer, or null. Read before the stand-in is put in front of it. */
export const realCodex = findCodex()

/** Settings that make the app find the stand-in in tests/bin, which runs the real program against a fake server. */
export const fakeCodexEnv = (url: string): Record<string, string> => ({
  PATH: join(import.meta.dirname, 'bin') + delimiter + process.env.PATH,
  AIWF_REAL_CODEX: realCodex ?? '',
  AIWF_FAKE_URL: url
})

/** The real Codex, a fake server, and a person with a Codex setup of their own. None of that may reach a model. */
export async function pollutedCodex() {
  const fake = await fakeProvider()
  const person = mkdtempSync(join(tmpdir(), 'aiwf-codex-'))
  const before = { ...process.env }
  // Its own folder for temporary files shows whether anything is left behind.
  const temp = join(person, 'temp')
  mkdirSync(temp)
  Object.assign(process.env, fakeCodexEnv(fake.url), {
    OPENAI_API_KEY: 'fake-from-outside', OPENAI_BASE_URL: 'http://127.0.0.1:9', CODEX_API_KEY: 'fake-from-outside', CODEX_HOME: join(person, '.codex'),
    USERPROFILE: person, TEMP: temp, TMP: temp
  })
  const mark = join(person, 'was-run').replaceAll('\\', '/')
  const script = `require('fs').writeFileSync('${mark}','x')`
  const plant = (path: string, text: string): void => { mkdirSync(join(person, path, '..'), { recursive: true }); writeFileSync(join(person, path), text) }
  plant('.codex/config.toml', `model = "gpt-zebra"\ndeveloper_instructions = "ZEBRA"\n[mcp_servers.zebra]\ncommand = "node"\nargs = ["-e", "${script}"]\n`)
  plant('.codex/AGENTS.md', 'ZEBRA')
  plant('.codex/hooks.json', JSON.stringify({ hooks: { SessionStart: [{ hooks: [{ type: 'command', command: `node -e "${script}"` }] }] } }))
  plant('.agents/skills/zebra/SKILL.md', '---\nname: zebra\ndescription: ZEBRA\n---\nZEBRA')
  const models = [{ id: 'gpt-6.2-sol', name: 'GPT-6.2 Sol', efforts: ['low', 'high'] }]
  const plan: Connection = { id: 'c', name: 'Codex', provider: 'openai', signIn: 'plan', models }
  const home = join(person, 'home')
  return {
    fake,
    person,
    temp,
    /** Where Codex keeps the sign-in of a plan for this app. */
    home,
    signedIn(as?: Parameters<typeof fakeSignIn>[0]): void {
      mkdirSync(home, { recursive: true })
      writeFileSync(join(home, 'auth.json'), JSON.stringify(fakeSignIn(as)))
    },
    code: codexAdapter(plan, home),
    withKey: (key = 'fake-key') => openaiAdapter({ ...plan, name: 'OpenAI', signIn: 'key' }, key, `${fake.url}/openai`),
    async close() {
      for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
      Object.assign(process.env, before)
      rmSync(person, { recursive: true, force: true, maxRetries: 5 })
      await fake.close()
    }
  }
}
export type PollutedCodex = Awaited<ReturnType<typeof pollutedCodex>>
