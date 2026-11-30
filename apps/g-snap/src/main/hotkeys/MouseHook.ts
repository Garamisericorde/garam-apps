import { lazyBindings } from '../native/ffi.js'
import type { MouseButtonName } from '@shared/hotkeys'

/**
 * Low-level mouse hook (WH_MOUSE_LL) for shortcuts bound to the middle or side
 * buttons. `globalShortcut` has no notion of mouse buttons, so this is the ONLY
 * path for them — without the FFI a mouse shortcut simply reports as failed.
 *
 * COST: unlike the keyboard hook, this one is called for every mouse MOVE, so
 * it is installed only while at least one mouse shortcut is bound. Moves are
 * rejected on the message id alone, before anything is decoded. While the main
 * thread is busy the system waits on this hook, so the cursor can hitch during
 * a synchronous capture — the same window in which the keyboard hook already
 * waits, and only for users who opted into a mouse shortcut.
 *
 * PRIVACY: reads only the message id and which X button; positions are never
 * touched. Nothing is stored, logged or transmitted.
 *
 * Both the down AND the up of a matched button are swallowed. Letting the up
 * through would hand the foreground app a release it never saw pressed, and a
 * side-button release is "browser back" in most apps.
 */

const WH_MOUSE_LL = 14
const HC_ACTION = 0

const WM_MOUSEMOVE = 0x0200
const WM_MBUTTONDOWN = 0x0207
const WM_MBUTTONUP = 0x0208
const WM_XBUTTONDOWN = 0x020b
const WM_XBUTTONUP = 0x020c

const XBUTTON1 = 1
const XBUTTON2 = 2

const VK_SHIFT = 0x10
const VK_CONTROL = 0x11
const VK_MENU = 0x12

const win32 = lazyBindings((koffi) => {
  const user32 = koffi.load('user32.dll')

  koffi.struct('MSLLHOOKSTRUCT', {
    x: 'int32_t',
    y: 'int32_t',
    mouseData: 'uint32_t',
    flags: 'uint32_t',
    time: 'uint32_t',
    dwExtraInfo: 'uintptr_t',
  })

  const MouseProc = koffi.proto(
    'intptr_t MouseProc(int nCode, uintptr_t wParam, MSLLHOOKSTRUCT *lParam)',
  )

  return {
    koffi,
    MouseProc,
    SetWindowsHookExW: user32.func(
      'void* SetWindowsHookExW(int idHook, MouseProc *lpfn, void *hmod, uint32_t dwThreadId)',
    ),
    UnhookWindowsHookEx: user32.func('int UnhookWindowsHookEx(void *hhk)'),
    CallNextHookEx: user32.func(
      'intptr_t CallNextHookEx(void *hhk, int nCode, uintptr_t wParam, MSLLHOOKSTRUCT *lParam)',
    ),
    GetAsyncKeyState: user32.func('int16_t GetAsyncKeyState(int vKey)'),
  }
})

type Win32 = NonNullable<ReturnType<typeof win32>>

export interface MouseBinding {
  button: MouseButtonName
  ctrl: boolean
  shift: boolean
  alt: boolean
  run: () => void
}

export class MouseHook {
  private handle: unknown = null
  /** Held so the JS callback is not garbage collected while native code owns it. */
  private callback: ReturnType<Win32['koffi']['register']> | null = null
  private bindings: MouseBinding[] = []
  /** Buttons whose down we swallowed; their up must be swallowed too. */
  private readonly held = new Set<MouseButtonName>()

  /** Replaces the bindings. Installs on first use, removes when empty. */
  apply(bindings: MouseBinding[]): boolean {
    this.bindings = bindings

    if (bindings.length === 0) {
      this.dispose()
      return true
    }
    if (this.handle) return true

    const api = win32()
    if (!api) return false

    try {
      this.callback = api.koffi.register((nCode: number, wParam: number, lParam: unknown) => {
        // The hot path: every move lands here. Leave before decoding anything.
        if (nCode !== HC_ACTION || wParam === WM_MOUSEMOVE) {
          return api.CallNextHookEx(null, nCode, wParam, lParam)
        }

        const event = this.classify(api, wParam, lParam)
        if (event) {
          if (event.down) {
            const match = this.match(api, event.button)
            if (match) {
              this.held.add(event.button)
              setImmediate(() => {
                try {
                  match.run()
                } catch {
                  // A handler must never take the hook down.
                }
              })
              return 1
            }
          } else if (this.held.delete(event.button)) {
            return 1
          }
        }
        return api.CallNextHookEx(null, nCode, wParam, lParam)
      }, api.koffi.pointer(api.MouseProc))

      this.handle = api.SetWindowsHookExW(WH_MOUSE_LL, this.callback, null, 0)
      if (!this.handle) {
        this.handle = null
        this.dispose()
        return false
      }
      return true
    } catch {
      this.callback = null
      this.handle = null
      return false
    }
  }

  private classify(
    api: Win32,
    wParam: number,
    lParam: unknown,
  ): { button: MouseButtonName; down: boolean } | null {
    switch (wParam) {
      case WM_MBUTTONDOWN:
        return { button: 'MouseMiddle', down: true }
      case WM_MBUTTONUP:
        return { button: 'MouseMiddle', down: false }
      case WM_XBUTTONDOWN:
      case WM_XBUTTONUP: {
        const info = api.koffi.decode(lParam, 'MSLLHOOKSTRUCT') as { mouseData: number }
        const which = (info.mouseData >>> 16) & 0xffff
        const button = which === XBUTTON1 ? 'Mouse4' : which === XBUTTON2 ? 'Mouse5' : null
        return button ? { button, down: wParam === WM_XBUTTONDOWN } : null
      }
      default:
        return null
    }
  }

  private match(api: Win32, button: MouseButtonName): MouseBinding | null {
    const down = (vk: number) => (api.GetAsyncKeyState(vk) & 0x8000) !== 0
    for (const b of this.bindings) {
      if (b.button !== button) continue
      if (b.ctrl !== down(VK_CONTROL)) continue
      if (b.shift !== down(VK_SHIFT)) continue
      if (b.alt !== down(VK_MENU)) continue
      return b
    }
    return null
  }

  dispose(): void {
    const api = this.handle || this.callback ? win32() : null
    if (this.handle) {
      try {
        api?.UnhookWindowsHookEx(this.handle)
      } catch {
        // Nothing useful to do if the unhook fails during shutdown.
      }
    }
    // koffi keeps a bounded table of registered callbacks. Dropping the JS
    // reference does not free the slot, and every suspend/resume (each shortcut
    // recorded in Settings) registers a new one — so release it explicitly, or
    // the hook eventually cannot be installed at all.
    if (this.callback) {
      try {
        api?.koffi.unregister(this.callback)
      } catch {
        // Already gone.
      }
    }
    this.handle = null
    this.callback = null
    this.bindings = []
    this.held.clear()
  }
}
