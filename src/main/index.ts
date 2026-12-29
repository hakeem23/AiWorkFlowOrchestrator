import { readFileSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrowserWindow, Menu, Notification, Tray, app, dialog, ipcMain, nativeImage, nativeTheme, net, powerMonitor, session, shell } from 'electron'
import icon from '../../resources/icon.ico?asset'
import bar from '../../resources/bar.png?asset'
import type { Events, RunRef } from '../shared/api'
import { MAC } from '../system/computer'
import { learnPath } from '../system/programs'
import { createApp, type App, type Question } from './handlers'
import { encryptedSecrets } from './secrets'

// Settings for other Claude programs must not change how this app connects.
for (const name of Object.keys(process.env)) if (/^ANTHROPIC_/i.test(name)) delete process.env[name]

// For tests: the window opens outside the screen. A hidden one would only be drawn once a second.
const offscreen = process.env.AIWF_OFFSCREEN === '1'
const dataDir = process.env.AIWF_DATA ?? join(homedir(), 'AiWorkFlowOrchestrator')

/** How Windows starts the app, if the person wants that. */
const AT_LOGIN = { path: process.execPath, args: ['--hidden'] }
let hidden = process.argv.includes('--hidden')
/** A Mac takes the icon out of the app itself, and cannot read this file. */
const ICON = MAC ? {} : { icon }

let window: BrowserWindow | null = null
/** True while at least one schedule is on. */
let scheduled = false
/** Whether closing the window only hides it: with a schedule, or because the app started without its window. */
const stays = (): boolean => scheduled || hidden
/** True once the person chose to quit, and not only to close the window. */
let quitting = false

if (!app.requestSingleInstanceLock()) app.quit()
else {
  // Windows only shows messages of a program that it can name.
  // For the installed app, this is the name from electron-builder.yml.
  app.setAppUserModelId(app.isPackaged ? 'aiworkflow-orchestrator' : process.execPath)
  app.on('second-instance', show)
  app.on('activate', show) // A click in the Dock of a Mac.
  app.on('before-quit', () => (quitting = true))
  app.on('window-all-closed', () => app.quit())
  void app
    .whenReady()
    .then(start)
    .catch((error: Error) => {
      dialog.showErrorBox('AiWorkFlowOrchestrator could not start', error.message)
      app.quit()
    })
}

async function start(): Promise<void> {
  if (MAC && app.isPackaged) {
    hidden = app.getLoginItemSettings().wasOpenedAtLogin
    await learnPath()
  }
  await mkdir(dataDir, { recursive: true })
  const orchestrator = createApp({
    configDir: app.getPath('userData'),
    dataDir,
    secrets: encryptedSecrets(app.getPath('userData')),
    confirm,
    async pickSave(name) {
      const { canceled, filePath } = await dialog.showSaveDialog(window!, {
        title: 'Export',
        defaultPath: join(app.getPath('documents'), name),
        filters: [{ name: 'JSON file', extensions: ['json'] }]
      })
      return canceled || !filePath ? null : filePath
    },
    async pickOpen() {
      const { canceled, filePaths } = await dialog.showOpenDialog(window!, {
        title: 'Import',
        properties: ['openFile'],
        filters: [{ name: 'JSON file', extensions: ['json'] }]
      })
      return canceled ? null : (filePaths[0] ?? null)
    },
    async pickFolder(title) {
      const { canceled, filePaths } = await dialog.showOpenDialog(window!, { title, properties: ['openDirectory'] })
      return canceled ? null : (filePaths[0] ?? null)
    },
    async browse(url) {
      // The address comes from the service. It must not start anything but the browser.
      if (!/^https?:$/.test(new URL(url).protocol)) throw new Error('This service has no valid sign-in page.')
      await shell.openExternal(url)
    },
    startup: {
      // Not kept in a file of the app, because the person can change it in the settings of the computer as well.
      get() {
        if (!app.isPackaged) return null
        return MAC ? app.getLoginItemSettings().openAtLogin : app.getLoginItemSettings(AT_LOGIN).executableWillLaunchAtLogin
      },
      set: (on) => app.setLoginItemSettings({ openAtLogin: on, ...(MAC ? {} : AT_LOGIN) })
    },
    trash: (path) => shell.trashItem(path),
    async open(path) {
      const problem = await shell.openPath(path)
      if (problem) throw new Error(problem)
    },
    send(event, data) {
      if (event === 'schedules') follow(data as Events['schedules'])
      send(event, data)
    },
    tell({ title, text, urgent, run }) {
      if (!window || window.isDestroyed() || window.isFocused()) return
      // A run can take long. The taskbar or the Dock shows when it is over, or when it needs the person.
      if (window.isVisible()) window.flashFrame(true)
      if (urgent) notify(title, text, run)
    }
  })
  // The network needs a moment after the computer wakes up.
  powerMonitor.on('resume', () => orchestrator.schedules.pause(60_000))

  ipcMain.handle('call', async (event, name: string, args: unknown[]) => {
    // Only the app's own page may ask for anything.
    if (event.senderFrame !== window?.webContents.mainFrame) return { error: 'Not allowed.' }
    const { api } = orchestrator
    if (!Object.hasOwn(api, name)) return { error: `Unknown request: ${name}` }
    try {
      return { value: await (api[name as keyof typeof api] as (...a: unknown[]) => Promise<unknown>)(...args) }
    } catch (error) {
      return { error: (error as Error).message }
    }
  })

  session.defaultSession.setPermissionRequestHandler((_page, permission, answer) => answer(permission === 'clipboard-sanitized-write'))
  Menu.setApplicationMenu(menu())
  open(orchestrator)
  if (hidden) {
    follow({})
    // The computer just started, so the network may need a moment.
    orchestrator.schedules.pause(60_000)
    for (let i = 0; i < 60 && !net.isOnline(); i++) await sleep(1000)
  }
  await orchestrator.resume().catch(() => {}) // The page shows what is wrong with the files.
}

function send<K extends keyof Events>(event: K, data: Events[K]): void {
  if (window && !window.isDestroyed()) window.webContents.send('event', event, data)
}

function show(): void {
  if (!window) return
  if (window.isMinimized()) window.restore()
  if (offscreen) window.showInactive()
  else window.show()
}

/** Messages have to be kept somewhere until they are gone. Otherwise a click on them can get lost. */
const messages = new Set<Notification>()

/** Shows a message of the system. Only for things that wait for the person, because it interrupts them. */
function notify(title: string, body: string, run?: RunRef): void {
  if (offscreen || !Notification.isSupported()) return
  const message = new Notification({ title, body, ...ICON })
  messages.add(message)
  message.on('close', () => messages.delete(message))
  message.on('click', () => {
    messages.delete(message)
    show()
    if (run) send('show', run)
  })
  message.show()
}

let tray: Tray | null = null

/** Keeps an icon next to the clock, or in the menu bar of a Mac, while the app can go on without its window. */
function follow(schedules: Events['schedules']): void {
  scheduled = Object.keys(schedules).length > 0
  if (!stays()) {
    tray?.destroy()
    tray = null
    // Without the icon there would be no way back to a hidden window.
    if (window && !window.isVisible()) show()
    return
  }
  if (tray || offscreen) return
  tray = new Tray(MAC ? barIcon() : icon)
  tray.setToolTip(app.getName())
  if (!MAC) tray.on('click', show) // A Mac opens the menu.
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open', click: show },
      { type: 'separator' },
      { label: 'Quit', click: () => app.quit() }
    ])
  )
}

/** Only its shape counts. macOS makes it black or white, to go with the menu bar. */
function barIcon(): Electron.NativeImage {
  const image = nativeImage.createFromBuffer(readFileSync(bar), { scaleFactor: 2 })
  image.setTemplateImage(true)
  return image
}

async function confirm({ title, detail, yes }: Question): Promise<boolean> {
  const { response } = await dialog.showMessageBox(window!, {
    type: 'question',
    message: title,
    detail,
    buttons: [yes, 'Cancel'],
    defaultId: 1,
    cancelId: 1,
    noLink: true
  })
  return response === 0
}

function open(orchestrator: App): void {
  window = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 720,
    minHeight: 480,
    show: false,
    ...ICON,
    ...(offscreen ? { x: -20_000, y: -20_000, skipTaskbar: true } : {}),
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#131619' : '#e8ebee',
    webPreferences: {
      preload: join(import.meta.dirname, '../preload/index.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      backgroundThrottling: !offscreen
    }
  })
  const page = window.webContents
  window.once('ready-to-show', () => !hidden && show())

  // The page never leaves the app. Links open in the browser.
  page.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  page.on('will-navigate', (event) => {
    if (event.url !== page.getURL()) event.preventDefault()
  })

  let closing = false
  let explained = false
  window.on('close', (event) => {
    event.preventDefault() // It goes away at the end of close(), once everything is saved.
    if (closing) return
    if (stays() && !quitting) {
      hide(window!)
      if (!explained) notify(`${app.getName()} is still running`, `${scheduled ? 'Your schedules go on. ' : ''}To quit, use the icon ${MAC ? 'in the menu bar' : 'next to the clock'}.`)
      explained = true
      return
    }
    closing = true
    void close().finally(() => (closing = quitting = false))
  })
  async function close(): Promise<void> {
    const question = {
      title: 'A step is still running. Close anyway?',
      detail:
        'It starts over the next time you open the app. If it already ran a command or changed something outside, it waits for you instead. ' +
        'Finished steps are kept.',
      yes: 'Close'
    }
    if (orchestrator.isRunning()) {
      show()
      if (!(await confirm(question))) return
    }
    // If the last change cannot be saved, the page says why and the app stays open. Closing again leaves the change behind.
    if ((await atMost(3000, pageSaved(page))) === false) return
    await atMost(8000, orchestrator.close())
    window?.destroy()
  }
  window.on('closed', () => (window = null))

  // Set by "npm run dev".
  const address = app.isPackaged ? '' : process.env.ELECTRON_RENDERER_URL
  void (address ? window.loadURL(address) : window.loadFile(join(import.meta.dirname, '../renderer/index.html')))
}

/** On a Mac, hiding a window in full screen would leave a black screen behind. */
function hide(window: BrowserWindow): void {
  if (!MAC || !window.isFullScreen()) return window.hide()
  window.once('leave-full-screen', () => window.hide())
  window.setFullScreen(false)
}

/** Asks the page to save the last edits, and returns whether that worked. */
function pageSaved(page: Electron.WebContents): Promise<boolean> {
  return new Promise((done) => {
    ipcMain.once('saved', (_event, saved: boolean) => done(saved))
    page.send('closing')
  })
}

const atMost = <T>(ms: number, work: Promise<T>): Promise<T | void> =>
  Promise.race([work.catch(() => {}), new Promise<void>((done) => setTimeout(done, ms))])

function menu(): Menu {
  return Menu.buildFromTemplate([
    ...(MAC ? [{ role: 'appMenu' as const }, { role: 'fileMenu' as const }] : [{ label: 'File', submenu: [{ label: 'Quit', click: () => app.quit() }] }]),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'zoomIn' },
        { role: 'zoomIn', accelerator: 'CommandOrControl+=', visible: false },
        { role: 'zoomOut' },
        { role: 'resetZoom' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
        { role: 'toggleDevTools' }
      ]
    },
    ...(MAC ? [{ role: 'windowMenu' as const }] : [])
  ])
}
