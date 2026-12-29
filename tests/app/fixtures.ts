import { execFileSync } from 'node:child_process'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, test as base } from '@playwright/test'
import { realClaude } from '../fake-claude'
import { fakeProvider, type FakeProvider } from '../fake-provider'
import { Computer } from './computer'

/** `start` opens a clean copy of the app. Afterwards no page may have reported a problem. */
export const test = base.extend<{ fake: FakeProvider; start(): Promise<Computer> }>({
  fake: async ({}, use) => {
    const fake = await fakeProvider((body) => ({ text: `# Written by ${body.model}` }))
    await use(fake)
    await fake.close()
  },
  start: async ({ fake }, use) => {
    const all: Computer[] = []
    await use(async () => {
      const computer = await Computer.start(fake)
      all.push(computer)
      return computer
    })
    for (const computer of all) {
      await computer.remove()
      expect(computer.problems).toEqual([])
    }
  }
})
test.skip(!realClaude, 'Claude Code is not installed')

export const git = (cwd: string, ...args: string[]): string => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim()

/** A small project of the person, with something in it that is not committed. */
export function shop(pc: Computer): string {
  const folder = join(pc.dir, 'shop')
  mkdirSync(folder)
  writeFileSync(join(folder, 'price.js'), "module.exports = (price, code) => price * (code ? 0.8 : 1) * (code ? 0.8 : 1)\n")
  for (const args of [['init', '-b', 'main'], ['config', 'user.name', 'Test'], ['config', 'user.email', 'test@example.com'], ['config', 'core.autocrlf', 'false'], ['add', '-A'], ['commit', '-m', 'first']]) git(folder, ...args)
  writeFileSync(join(folder, 'notes.txt'), 'not committed')
  return folder
}

/** Two steps with two providers: Claude Code first, then Ollama. */
export async function twoSteps(pc: Computer): Promise<void> {
  await pc.connectClaudeCode()
  await pc.connectOllama()
  await pc.newWorkflow('Jira ticket', 'Ticket')
  await pc.addStep('Analyze ticket', 'Claude Code', 'Claude Opus 5.6', 'max', 'Explain what has to be done.')
  await pc.addStep('Write plan', 'Ollama', 'gpt-oss:20b', 'low', 'Write a plan from the analysis.')
}
