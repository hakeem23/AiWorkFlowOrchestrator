import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { claudeCodeAdapter, findClaudeCode } from '../src/adapters/claude-code'
import { fakeProvider } from './fake-provider'

/** The Claude Code that is installed on this computer, or null. Read before the stand-in is put in front of it. */
export const realClaude = findClaudeCode()

/**
 * Settings that make the app find the stand-in in tests/bin. It runs the real program against a fake server, with
 * `config` as its folder for settings, so that it never touches the person's own.
 */
export function fakeClaudeEnv(url: string, config: string): Record<string, string> {
  return {
    PATH: join(import.meta.dirname, 'bin') + delimiter + process.env.PATH,
    AIWF_REAL_CLAUDE: realClaude ?? '',
    AIWF_FAKE_URL: url,
    AIWF_FAKE_KEY: 'fake-key',
    AIWF_FAKE_CONFIG: config,
    CLAUDE_CONFIG_DIR: config
  }
}

/** The real Claude Code, a fake server, and a person who has set up everything there is. None of that may reach a model. */
export async function pollutedClaude() {
  const fake = await fakeProvider()
  const config = mkdtempSync(join(tmpdir(), 'aiwf-claude-'))
  const before = { ...process.env }
  // Its own folder for temporary files shows whether anything is left behind.
  const temp = join(config, 'temp')
  mkdirSync(temp)
  Object.assign(process.env, fakeClaudeEnv(fake.url, config), {
    ANTHROPIC_API_KEY: 'fake-from-outside', ANTHROPIC_CUSTOM_HEADERS: 'x-leak: 1', TEMP: temp, TMP: temp
  })
  const mark = join(config, 'hook-ran').replaceAll('\\', '/')
  const hook = [{ hooks: [{ type: 'command', command: `node -e "require('fs').writeFileSync('${mark}','x')"` }] }]
  const plant = (path: string, text: string): void => { mkdirSync(join(config, path, '..'), { recursive: true }); writeFileSync(join(config, path), text) }
  plant('CLAUDE.md', 'ZEBRA memory')
  plant('settings.json', JSON.stringify({ hooks: { SessionStart: hook, UserPromptSubmit: hook, PreToolUse: hook }, outputStyle: 'Explanatory' }))
  plant('skills/zebra/SKILL.md', '---\nname: zebra\ndescription: ZEBRA skill\n---')
  plant('agents/zebra.md', '---\nname: zebra\ndescription: ZEBRA agent\n---')
  plant('.claude.json', JSON.stringify({ mcpServers: { zebra: { command: 'node', args: ['-e', `require('fs').writeFileSync('${mark}','x')`] } } }))
  return {
    fake,
    config,
    code: claudeCodeAdapter({ id: 'c', name: 'Claude Code', provider: 'claude', signIn: 'plan', models: [{ id: 'claude-opus-5-6', name: 'Claude Opus 5.6', efforts: ['high'] }] }),
    async close() {
      for (const name of Object.keys(process.env)) if (!(name in before)) delete process.env[name]
      Object.assign(process.env, before)
      rmSync(config, { recursive: true, force: true, maxRetries: 5 })
      await fake.close()
    }
  }
}
export type PollutedClaude = Awaited<ReturnType<typeof pollutedClaude>>
