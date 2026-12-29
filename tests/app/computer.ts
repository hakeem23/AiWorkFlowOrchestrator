import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _electron, expect, type ElectronApplication, type Page } from '@playwright/test'
import { fakeClaudeEnv } from '../fake-claude'
import { fakeCodexEnv } from '../fake-codex'
import { fakeGrokEnv } from '../fake-grok'
import type { FakeProvider } from '../fake-provider'

/** One computer with the app on it: its own profile, its own data folder, and no window on the real screen. */
export class Computer {
  app!: ElectronApplication
  page!: Page
  readonly problems: string[] = []

  private constructor(
    readonly dir: string,
    private readonly fake: FakeProvider,
    private readonly env: Record<string, string>
  ) {}

  static async start(fake: FakeProvider): Promise<Computer> {
    const dir = await mkdtemp(join(tmpdir(), 'aiwf-pc-'))
    const computer = new Computer(dir, fake, { ...fakeClaudeEnv(fake.url, join(dir, 'claude')), ...fakeCodexEnv(fake.url), ...fakeGrokEnv(fake.url, join(dir, 'said.txt')) })
    await computer.open()
    return computer
  }

  get data(): string {
    return join(this.dir, 'data')
  }

  /** Starts the app. With AIWF_APP, this is the built program at that path instead of the one in the folder "out". */
  async open(...switches: string[]): Promise<void> {
    const built = process.env.AIWF_APP
    this.app = await _electron.launch({
      executablePath: built,
      // Without the second switch, Windows would tell the page that nobody can see it.
      args: [...(built ? [] : ['.']), '--disable-features=CalculateNativeWinOcclusion', `--user-data-dir=${join(this.dir, 'profile')}`, ...switches],
      env: { ...(process.env as Record<string, string>), ...this.env, AIWF_DATA: this.data, AIWF_OFFSCREEN: '1' }
    })
    // Sends what would go to DeepSeek to the fake server. Done from here, so that the app has no such switch.
    await this.app.evaluate((_electron, url) => {
      const real = globalThis.fetch
      globalThis.fetch = (input, init) => real(String(input).replace('https://api.deepseek.com', url), init)
    }, this.fake.url)
    this.page = await this.app.firstWindow()
    this.page.on('console', (m) => m.type() === 'error' && this.problems.push(m.text()))
    this.page.on('pageerror', (error) => this.problems.push(error.message))
    await expect(this.page.getByRole('navigation')).toBeVisible()
  }

  /** Sends what would go to the address `from` to a fake service, also when the app opens it in the browser. */
  async redirect(from: string, service: { base: string }): Promise<void> {
    await this.app.evaluate(
      ({ shell }, [from, to]) => {
        const real = globalThis.fetch
        const other = (url: string): string => url.replace(from, to)
        globalThis.fetch = (input, init) => real(input instanceof Request ? input : other(String(input)), init)
        shell.openExternal = async (url) => void (await real(other(url)))
      },
      [from, service.base] as const
    )
  }

  /** Makes the window about as small and dark as it gets. */
  async smallAndDark(): Promise<void> {
    await this.page.emulateMedia({ colorScheme: 'dark' })
    await this.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.setSize(760, 620))
    await expect.poll(() => this.page.evaluate(() => innerWidth)).toBeLessThan(800)
  }

  /** Whether everything is inside the window, so that only parts of it scroll. */
  async fits(): Promise<void> {
    const over = await this.page.evaluate(() => [document.documentElement.scrollWidth - innerWidth, document.documentElement.scrollHeight - innerHeight])
    expect(over).toEqual([0, 0])
  }

  /** Answers the next Windows dialogs: yes or no to questions, and this path for opening and saving. */
  async answer(yes: boolean, path = ''): Promise<void> {
    await this.app.evaluate(
      ({ dialog }, [yes, path]) => {
        dialog.showMessageBox = (async () => ({ response: yes ? 0 : 1, checkboxChecked: false })) as typeof dialog.showMessageBox
        dialog.showSaveDialog = (async () => ({ canceled: !path, filePath: path })) as typeof dialog.showSaveDialog
        dialog.showOpenDialog = (async () => ({ canceled: !path, filePaths: [path] })) as typeof dialog.showOpenDialog
      },
      [yes, path] as const
    )
  }

  async close(): Promise<void> {
    await this.answer(true)
    await this.app.close()
  }

  /** Presses the X of the window, twice, as people do when nothing seems to happen. */
  async pressClose(): Promise<void> {
    const gone = this.app.waitForEvent('close')
    await this.app.evaluate(({ BrowserWindow }) => {
      const [window] = BrowserWindow.getAllWindows()
      window!.close()
      window!.close()
    })
    await gone
  }

  /** Ends the app the hard way, like a power cut. */
  async crash(): Promise<void> {
    const main = this.app.process()
    const gone = new Promise((done) => main.once('exit', done))
    spawnSync('taskkill', ['/pid', String(main.pid), '/t', '/f'])
    await gone
  }

  async remove(): Promise<void> {
    await this.close().catch(() => {})
    await rm(this.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {})
  }

  /** Every file the app wrote, as one text. */
  async allFiles(): Promise<string> {
    const files = (await readdir(this.dir, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())
    return (await Promise.all(files.map((f) => readFile(join(f.parentPath, f.name), 'latin1').catch(() => '')))).join('\n')
  }

  // The things a person does.

  go(name: 'Workflows' | 'Runs' | 'Models' | 'Skills' | 'Tools' | 'Settings'): Promise<void> {
    return this.page.getByRole('navigation').getByRole('button', { name }).click()
  }

  async connectClaudeCode(): Promise<void> {
    await this.go('Models')
    await this.page.getByRole('button', { name: 'Add connection' }).click()
    await expect(this.page.getByText('Claude Code is connected')).toBeVisible()
  }

  async connectOllama(): Promise<void> {
    await this.go('Models')
    await this.page.getByLabel('Provider').selectOption({ label: 'Local model (Ollama)' })
    await this.page.getByLabel('Address').fill(this.fake.url)
    await this.page.getByRole('button', { name: 'Add connection' }).click()
    await expect(this.page.getByText('Ollama is connected')).toBeVisible()
  }

  async connectDeepSeek(key: string): Promise<void> {
    await this.go('Models')
    await this.page.getByLabel('Provider').selectOption('DeepSeek')
    await this.page.getByLabel('API key', { exact: true }).fill(key)
    await this.page.getByRole('button', { name: 'Add connection' }).click()
    await expect(this.page.getByText('DeepSeek is connected')).toBeVisible()
  }

  async newWorkflow(name: string, question = ''): Promise<void> {
    await this.go('Workflows')
    await this.page.getByRole('button', { name: 'New workflow' }).click()
    await this.page.getByRole('dialog').getByLabel('Name').fill(name)
    await this.page.keyboard.press('Enter')
    await expect(this.page.getByLabel('Workflow name')).toHaveValue(name)
    if (question) await this.page.getByLabel('What to ask for when it starts').fill(question)
  }

  /** Adds a step after the last one. */
  async addStep(name: string, connection: string, model: string, effort: string, instructions: string): Promise<void> {
    await this.page.getByRole('button', { name: /^Add a step/ }).last().click()
    await expect(this.page.getByLabel('Name', { exact: true })).toBeFocused()
    await this.page.keyboard.type(name)
    await this.page.getByLabel('Connection').selectOption({ label: connection })
    await this.page.getByLabel('Model', { exact: true }).selectOption({ label: model })
    await this.page.getByRole('radio', { name: effort, exact: true }).check({ force: true })
    await this.page.getByLabel('Instructions', { exact: true }).fill(instructions)
  }

  async run(...answers: string[]): Promise<void> {
    await this.page.getByRole('button', { name: 'Run', exact: true }).click()
    if (!answers.length) return
    const boxes = this.page.getByRole('dialog').getByRole('textbox')
    for (const [i, text] of answers.entries()) await boxes.nth(i).fill(text)
    await this.page.getByRole('dialog').getByRole('button', { name: 'Run', exact: true }).click()
  }

  /** The facts under the name of the open run, such as "Today, 09:30. Done". */
  get facts() {
    return this.page.locator('.runs .lead')
  }

  /** Saves a picture of the window when AIWF_SHOTS names a folder. */
  async shot(name: string): Promise<void> {
    if (process.env.AIWF_SHOTS) await this.page.screenshot({ path: join(process.env.AIWF_SHOTS, `${name}.png`) })
  }
}
