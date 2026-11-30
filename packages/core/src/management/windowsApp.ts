import { execFile, spawn } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { app, BrowserWindow, dialog } from 'electron'

type AppId = 'g-snap' | 'g-note' | 'g-vector' | 'g-recorder'
type Status = { enabled?: boolean; ready?: boolean; check?: boolean; appVersion?: string }
type Options = {
  canUpdate?: () => boolean
  beforeRestart?: (updating: boolean) => Promise<boolean | void>
  setEditorEnabled?: (enabled: boolean) => void
  /**
   * Apply an update staged by an earlier run at startup only when the app was
   * started with `--hidden` (a tray start nobody is watching). Any other launch
   * is a person asking for the app; quitting it before a window exists looks
   * exactly like an app that does not open. The update then waits for a poll
   * that finds `canUpdate()` true.
   */
  applyAtStartupOnlyWhenHidden?: boolean
  /**
   * Where management decisions are written. The app's own logger, so a quit for
   * an update is explained in the log the user sends rather than in a console
   * nobody sees in a packaged build.
   */
  log?: (level: 'info' | 'warn', message: string) => void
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

/** Quotes one argument for a Windows command line (CommandLineToArgvW rules). */
function quoteArg(arg: string): string {
  if (arg && !/[\s"]/.test(arg)) return arg
  let out = '"'
  let slashes = 0
  for (const ch of arg) {
    if (ch === '\\') {
      slashes++
      continue
    }
    out += ch === '"' ? '\\'.repeat(slashes * 2 + 1) + '"' : '\\'.repeat(slashes) + ch
    slashes = 0
  }
  return out + '\\'.repeat(slashes * 2) + '"'
}

/**
 * Starts a process that OUTLIVES this one, hidden. Resolves true once it exists.
 *
 * Neither obvious way works for the updater, and each failed silently:
 *
 * - `spawn(..., { detached: true })` creates the child with DETACHED_PROCESS,
 *   i.e. without a console, and Windows PowerShell started like that exits 0
 *   having run NOTHING. The app quit for an update that never came.
 * - Without `detached` it runs, but g-snap is started by its logon task, and
 *   Task Scheduler kills the task's whole process tree when the app exits —
 *   taking the updater with it before it does anything.
 *
 * Both measured with a scratch task: a child that sleeps and then writes a file
 * never wrote it. A process created through WMI (`Win32_Process.Create`) is
 * created by the WMI service, outside this process's job, in the caller's
 * session and with the caller's token — it survived. A plain spawn remains the
 * fallback for when WMI is unavailable; outside a task it is enough.
 */
async function launchIndependent(powershell: string, file: string, args: string[]): Promise<boolean> {
  const commandLine = [file, ...args].map(quoteArg).join(' ')
  const helper =
    '$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; ' +
    '$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create ' +
    '-Arguments @{ CommandLine = $env:GARAM_LAUNCH; ProcessStartupInformation = $si }; ' +
    'if ($r.ReturnValue -ne 0) { exit [int]$r.ReturnValue }'
  try {
    // The command line travels in the environment, so no quoting is nested.
    await execute(powershell, ['-NoProfile', '-NonInteractive', '-Command', helper], {
      env: { ...process.env, GARAM_LAUNCH: commandLine },
      timeout: 20_000,
      windowsHide: true,
    })
    return true
  } catch (error) {
    console.warn('WMI launch failed, falling back to spawn', error instanceof Error ? error.message : error)
  }
  try {
    const child = spawn(file, args, { stdio: 'ignore', windowsHide: true })
    child.on('error', (error) => console.error('Could not launch the Garam updater', error))
    child.unref()
    return true
  } catch {
    return false
  }
}

/**
 * How long a handoff to the updater counts as "just happened". Starting again
 * inside this window with the update still marked ready means the updater never
 * ran — quitting again would only repeat it, at every start, with nothing in
 * any log: the app would simply never stay open.
 */
const HANDOFF_WINDOW_MS = 10 * 60_000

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
  const log = (level: 'info' | 'warn', message: string): void => {
    if (options.log) options.log(level, message)
    else if (level === 'warn') console.warn(message)
    else console.info(message)
  }
  const hiddenStart = process.argv.includes('--hidden')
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

  const handoffPath = join(app.getPath('userData'), 'update-handoff.json')

  function recentHandoff(): boolean {
    try {
      const last = JSON.parse(readFileSync(handoffPath, 'utf8')) as { version?: string; at?: number }
      return last.version === app.getVersion() && typeof last.at === 'number' && Date.now() - last.at < HANDOFF_WINDOW_MS
    } catch {
      return false
    }
  }

  /** Hands over to the updater, which waits for this process to exit. */
  async function startInstaller(): Promise<boolean> {
    // An app that was already up when the update arrived was sitting in the
    // tray; bring it back the same way instead of popping a window unasked.
    const relaunchHidden = hiddenStart || started
    const launched = await launchIndependent(powershell, powershell, [
      ...args, '-Mode', 'Apply', '-ParentPid', String(process.pid), '-AppExe', process.execPath,
      ...(relaunchHidden ? ['-HiddenStart'] : []),
    ])
    log(launched ? 'info' : 'warn', launched
      ? 'Quitting to install a downloaded update; the updater restarts the app when it is done'
      : 'Could not start the updater; staying up on the current version')
    if (launched) {
      try {
        writeFileSync(handoffPath, JSON.stringify({ version: app.getVersion(), at: Date.now() }))
      } catch {
        // Only the loop guard depends on it.
      }
    }
    return launched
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
      // Launched BEFORE quitting, and awaited: a will-quit handler cannot wait
      // for the WMI round trip, and if the launch fails the app must stay up.
      if (!(await startInstaller())) {
        restarting = false
        return
      }
      installing = true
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
      log('warn', `Garam management check failed (${error instanceof Error ? error.name : 'unknown error'})`)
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
  // A ready flag only means something if THIS version left it and has not
  // already tried to act on it: a state file written by another version (the
  // app was installed by hand) or a handoff that just happened would otherwise
  // make the app quit at every start. The agent's next poll re-decides.
  const stale = state.appVersion !== undefined && state.appVersion !== app.getVersion()
  const deferred = options.applyAtStartupOnlyWhenHidden === true && !hiddenStart
  if (state.ready && !stale && !recentHandoff() && !deferred) {
    await restart(true)
    if (restarting) return
  } else if (state.ready) {
    const why = stale ? 'state from another version'
      : deferred ? 'interactive launch; it installs once the app is idle'
      : 'handoff already attempted'
    log('warn', `Update marked ready but not applied at startup (${why}); starting normally`)
  }
  if (blocked) {
    log('warn', 'This installation is disabled by its administrator')
    showDisabled()
  } else await launch()
  setInterval(() => { void poll() }, 60_000).unref()
  void poll()
}
