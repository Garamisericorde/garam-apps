import { globalShortcut } from 'electron'
import type { Logger } from '@garam/core'
import type { HotkeyStatus } from '@shared/types'
import { parseShortcut } from '@shared/hotkeys'
import { KeyboardHook, parseAccelerator, type HookBinding } from './KeyboardHook.js'
import { MouseHook, type MouseBinding } from './MouseHook.js'

export interface HotkeyBindings {
  hotkeyRegion: string
  /** Second shortcut for the same action, e.g. a side mouse button. */
  hotkeyRegionAlt: string
  hotkeyFullscreen: string
}

export interface HotkeyActions {
  onRegion: () => void
  onFullscreen: () => void
}

/**
 * Manages the global shortcuts.
 *
 * PrintScreen is registered TWICE, on purpose:
 *
 * - A low-level keyboard hook. Electron can register PrintScreen directly, but
 *   Windows then runs its own PrintScreen handling and that blocks this process
 *   for ~530 ms before any of our code runs. The hook swallows the key so that
 *   never starts. See KeyboardHook.ts.
 * - `globalShortcut` as well. Anti-cheat software in games routinely blocks or
 *   strips low-level keyboard hooks to stop macro tools, and then the hook
 *   never fires — the capture simply did not happen, with nothing in the log.
 *   `RegisterHotKey`, which is what globalShortcut uses, is a different
 *   mechanism and can still work there.
 *
 * The two do not collide: when the hook fires it swallows the key, so the OS
 * hotkey never sees it. When the hook is blocked, the key reaches the OS and
 * globalShortcut fires instead. A double trigger would be harmless anyway,
 * since opening an already-open overlay is a no-op.
 *
 * Any other accelerator just uses `globalShortcut`, which has no such tax.
 *
 * Mouse buttons (middle, side) go to a low-level mouse hook — see MouseHook.ts.
 * There is no fallback for them: `globalShortcut` cannot express a mouse button.
 *
 * While the Settings window is recording a new shortcut, everything is
 * SUSPENDED: otherwise the hook swallows PrintScreen (or the bound mouse button)
 * before the Settings window can see it, and the box never changes.
 *
 * If another app (OneDrive, GeForce Experience, Dropbox) already owns a
 * shortcut, `globalShortcut.register` quietly returns false. We track that and
 * surface a warning in the Settings window.
 */
export class HotkeyManager {
  private status: HotkeyStatus = { hotkeyRegion: false, hotkeyRegionAlt: true, hotkeyFullscreen: false }
  private readonly hook = new KeyboardHook()
  private readonly mouse = new MouseHook()
  private bindings: HotkeyBindings | null = null
  private suspended = false

  constructor(
    private readonly log: Logger,
    private readonly actions: HotkeyActions,
  ) {}

  /** Releases previous registrations and registers the given shortcuts. */
  apply(bindings: HotkeyBindings): HotkeyStatus {
    this.bindings = bindings
    // Recording in Settings: remember the new set, register it on resume.
    if (this.suspended) return this.status

    globalShortcut.unregisterAll()

    const wanted: Array<{
      accelerator: string
      handler: () => void
      label: string
      key: keyof HotkeyStatus
    }> = [
      {
        accelerator: bindings.hotkeyRegion,
        handler: this.actions.onRegion,
        label: 'region select',
        key: 'hotkeyRegion',
      },
      {
        accelerator: bindings.hotkeyRegionAlt,
        handler: this.actions.onRegion,
        label: 'region select, second',
        key: 'hotkeyRegionAlt',
      },
      {
        accelerator: bindings.hotkeyFullscreen,
        handler: this.actions.onFullscreen,
        label: 'full screen',
        key: 'hotkeyFullscreen',
      },
    ]

    const hookBindings: HookBinding[] = []
    /** Hook-handled keys and whether their OS fallback registered. */
    const hookKeys: Array<{ key: keyof HotkeyStatus; osOk: boolean }> = []
    const mouseBindings: Array<{ binding: MouseBinding; key: keyof HotkeyStatus }> = []
    // An empty box is a choice, not a failure — no warning for it.
    const status: HotkeyStatus = { hotkeyRegion: true, hotkeyRegionAlt: true, hotkeyFullscreen: true }
    const seen = new Set<string>()

    for (const item of wanted) {
      const accelerator = item.accelerator.trim()
      if (!accelerator) continue

      // The same shortcut in two boxes: the second registration would fail and
      // look like a conflict with another app. It already works; say so.
      const identity = accelerator.toLowerCase()
      if (seen.has(identity)) continue
      seen.add(identity)

      const shortcut = parseShortcut(accelerator)
      if (shortcut?.mouse) {
        mouseBindings.push({
          binding: {
            button: shortcut.mouse,
            ctrl: shortcut.ctrl,
            shift: shortcut.shift,
            alt: shortcut.alt,
            run: item.handler,
          },
          key: item.key,
        })
        continue
      }

      const parsed = parseAccelerator(accelerator)
      if (parsed) {
        hookBindings.push({ ...parsed, run: item.handler })
        // Also register the OS hotkey as a fallback for contexts where the hook
        // is blocked (anti-cheat). Failure here is not fatal — the hook is the
        // primary path.
        const osOk = this.register(accelerator, item.handler, `${item.label}, fallback`)
        hookKeys.push({ key: item.key, osOk })
        if (!osOk) {
          this.log.debug(`No OS-level fallback for ${accelerator}; hook only`)
        }
        continue
      }

      status[item.key] = this.register(accelerator, item.handler, item.label)
    }

    if (hookBindings.length > 0) {
      const ok = this.hook.apply(hookBindings)
      if (ok) {
        this.log.info(
          `Keyboard hook active for ${hookBindings.length} PrintScreen shortcut(s) — Windows' own handling is bypassed`,
        )
      } else {
        // The hook is the fast path, not the only path; fall back so the
        // shortcut still works, just with the Windows tax.
        this.log.warn('Keyboard hook could not be installed; the OS hotkey fallback carries it')
      }
      // Working if EITHER path is live. Only both failing is a dead shortcut,
      // and that is exactly the case Settings must warn about.
      for (const h of hookKeys) status[h.key] = ok || h.osOk
    } else {
      this.hook.apply([])
    }

    const mouseOk = this.mouse.apply(mouseBindings.map((m) => m.binding))
    if (mouseBindings.length > 0) {
      if (mouseOk) {
        this.log.info(`Mouse hook active for ${mouseBindings.length} mouse shortcut(s)`)
      } else {
        this.log.warn('Mouse hook could not be installed; mouse-button shortcuts will not fire')
        for (const m of mouseBindings) status[m.key] = false
      }
    }

    this.status = status
    return this.status
  }

  /**
   * Stops listening, so the Settings window can record the very key or button
   * that is currently bound. Always paired with `resume()`.
   */
  suspend(): void {
    if (this.suspended) return
    this.suspended = true
    globalShortcut.unregisterAll()
    this.hook.apply([])
    this.mouse.apply([])
    this.log.debug('Shortcuts suspended while Settings records a new one')
  }

  resume(): void {
    if (!this.suspended) return
    this.suspended = false
    if (this.bindings) this.apply(this.bindings)
    this.log.debug('Shortcuts resumed')
  }

  get current(): HotkeyStatus {
    return this.status
  }

  dispose(): void {
    globalShortcut.unregisterAll()
    this.hook.dispose()
    this.mouse.dispose()
  }

  private register(accelerator: string, handler: () => void, label: string): boolean {
    try {
      const ok = globalShortcut.register(accelerator, handler)
      if (ok) {
        this.log.info(`Shortcut registered (${label}): ${accelerator}`)
      } else {
        this.log.warn(
          `Could not register shortcut (${label}): ${accelerator} — another app may be using it`,
        )
      }
      return ok
    } catch (err) {
      // An invalid accelerator string throws.
      this.log.error(`Invalid shortcut (${label}): ${accelerator}`, err)
      return false
    }
  }
}
