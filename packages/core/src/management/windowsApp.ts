import { execFile, spawn } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, BrowserWindow, dialog } from 'electron'

type AppId = 'g-snap' | 'g-note' | 'g-vector' | 'g-recorder'
type Status = { enabled?: boolean; ready?: boolean; check?: boolean }
type Options = {
  canUpdate?: () => boolean
  beforeRestart?: (updating: boolean) => Promise<boolean | void>
  setEditorEnabled?: (enabled: boolean) => void
}

let blocked = false
let notice: BrowserWindow | undefined
let focusNotice: (() => void) | undefined
let unsavedWork = false

export function reportUnsavedWork(value: boolean): void {
  unsavedWork = value
}

export function isManagementBlocked(): boolean {
  if (!blocked) return false
  focusNotice?.()
  return true
}

const execute = promisify(execFile)
const embeddedNotice = 'data:text/html;charset=utf-8,' + encodeURIComponent(
  '<!doctype html><meta charset="utf-8"><title>Application disabled</title>' +
    '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; style-src \'unsafe-inline\'">' +
    '<body style="margin:32px;background:#141425;color:#f2efff;font:16px system-ui">' +
    '<h1>Application disabled</h1><p>This installation has been disabled by your administrator.</p>',
)

export async function startManagedWindowsApp(id: AppId, start: () => void | Promise<void>, options: Options = {}): Promise<void> {
  if (process.platform !== 'win32' || !app.isPackaged) {
    await start()
    return
  }
  const home = id === 'g-snap'
    ? join(process.env['ProgramFiles'] ?? 'C:/Program Files', 'Garam Management', id)
    : join(process.env['LOCALAPPDATA'] ?? join(app.getPath('appData'), '..', 'Local'), 'Garam', 'Management', id)
  const script = join(process.resourcesPath, 'garam-management', 'agent.ps1')
  const powershell = join(process.env['SystemRoot'] ?? 'C:/Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-AppId', id, '-Version', app.getVersion()]
  const events = new Set<string>(['started'])
  let starting = false
  let started = false
  let restarting = false
  let downloading = false
  let polling = false
  let installing = false
  let showingUpdateNotice = false

  function readState(): Status {
    try {
      return JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    } catch {
      return {}
    }
  }

  function startInstaller(): void {
    const child = spawn(powershell, [
      ...args, '-Mode', 'Apply', '-ParentPid', String(process.pid), '-AppExe', process.execPath,
      ...(process.argv.includes('--hidden') ? ['-HiddenStart'] : []),
    ], { detached: true, stdio: 'ignore', windowsHide: true })
    child.on('error', (error) => console.error('Could not launch the Garam updater', error))
    child.unref()
  }

  function showDisabled(): void {
    if (notice && !notice.isDestroyed()) {
      notice.show()
      return
    }
    notice = new BrowserWindow({
      width: 470, height: 235, resizable: false, autoHideMenuBar: true,
      webPreferences: { nodeIntegration: false, sandbox: true },
    })
    notice.on('closed', () => { notice = undefined })
    void notice.loadURL(embeddedNotice)
  }
  focusNotice = showDisabled

  async function launch(): Promise<void> {
    starting = true
    try { await start(); started = true } finally { starting = false }
  }

  async function restart(update: boolean): Promise<void> {
    if (restarting || starting) return
    restarting = true
    if (started) {
      try {
        if (await options.beforeRestart?.(update) === false) {
          restarting = false
          return
        }
      } catch (error) {
        restarting = false
        throw error
      }
    }
    if (update) {
      installing = true
      app.once('will-quit', startInstaller)
    } else {
      app.relaunch()
    }
    app.quit()
  }

  async function applyPolicy(enabled: boolean): Promise<void> {
    if (enabled === !blocked) return
    if (options.setEditorEnabled) {
      blocked = !enabled
      if (enabled) {
        if (!started) await launch()
        options.setEditorEnabled(true)
        // The editor must have a window before closing the disabled notice.
        notice?.close()
      } else {
        options.setEditorEnabled(false)
        showDisabled()
      }
    } else {
      await restart(false)
    }
  }

  async function poll(): Promise<void> {
    if (polling || downloading || restarting) return
    polling = true
    try {
      const pending = [...events]
      const result = await execute(powershell, [
        ...args, '-Mode', 'Poll', ...(blocked ? ['-Disabled'] : []),
        ...(pending.length ? ['-Events', pending.join(',')] : []),
      ], { timeout: 30_000, windowsHide: true })
      const output = result.stdout.split(/\r?\n/).reverse().find((line) => line.startsWith('{'))
      if (!output) return
      pending.forEach((event) => events.delete(event))
      const status = JSON.parse(output) as Status
      if (typeof status.enabled === 'boolean') await applyPolicy(status.enabled)
      if (restarting) return
      if (status.ready) {
        if (!unsavedWork && (options.canUpdate?.() ?? true)) {
          await restart(true)
          return
        }
        if (unsavedWork && !showingUpdateNotice && !blocked) {
          showingUpdateNotice = true
          void dialog.showMessageBox({
            type: 'info', title: 'Update downloaded',
            message: 'Save your open work to install the update automatically.',
          })
        }
      }
      if (status.check) {
        downloading = true
        void execute(powershell, [...args, '-Mode', 'Download'], { timeout: 285_000, windowsHide: true })
          .catch(() => undefined)
          .finally(() => {
            downloading = false
            void poll()
          })
      }
    } catch (error) {
      console.warn('Garam management check failed', error instanceof Error ? error.name : 'Unknown error')
    } finally {
      polling = false
    }
  }

  app.on('render-process-gone', () => events.add('process-error'))
  app.on('child-process-gone', (_event, detail) => {
    if (detail.reason !== 'clean-exit') events.add('process-error')
  })
  const state = readState()
  blocked = state.enabled === false
  // Prevent a closed management notice from racing the updater's final quit.
  app.on('before-quit', () => { if (installing) notice?.hide() })
  if (state.ready) {
    await restart(true)
    return
  }
  if (blocked) showDisabled()
  else await launch()
  setInterval(() => { void poll() }, 60_000).unref()
  void poll()
}
