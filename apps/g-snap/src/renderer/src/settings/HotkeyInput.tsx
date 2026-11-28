import { useEffect, useRef, useState } from 'react'
import { Input } from '@garam/ui'
import { DOM_MOUSE_BUTTONS } from '@shared/hotkeys'
import { t } from '@shared/i18n/index.js'

/** Keys that need translating into Electron accelerator names. */
const KEY_ALIASES: Record<string, string> = {
  ' ': 'Space',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Escape: 'Esc',
  PrintScreen: 'PrintScreen',
  Enter: 'Return',
}

const MODIFIER_KEYS = new Set(['Control', 'Shift', 'Alt', 'Meta'])

export interface HotkeyInputProps {
  value: string
  onChange: (accelerator: string) => void
  /** Show a warning when the OS refused to register the shortcut. */
  invalid?: boolean
  id?: string
}

function modifiers(e: KeyboardEvent | MouseEvent): string[] {
  const parts: string[] = []
  if (e.ctrlKey) parts.push('Ctrl')
  if (e.shiftKey) parts.push('Shift')
  if (e.altKey) parts.push('Alt')
  if (e.metaKey) parts.push('Super')
  return parts
}

/**
 * Waits for a key combination — or a middle/side mouse button — once clicked
 * and converts it into a shortcut string. Modifiers alone are not accepted;
 * Esc cancels, Backspace or Delete clears.
 *
 * Two traps this works around:
 *
 * - The main process hooks swallow the CURRENTLY bound key (PrintScreen above
 *   all) before this window can see it, so recording asks main to suspend them.
 * - Windows never delivers a keydown for PrintScreen to an application, only
 *   the keyup. Listening to keydown alone made PrintScreen impossible to bind.
 */
export function HotkeyInput({ value, onChange, invalid, id }: HotkeyInputProps) {
  const [capturing, setCapturing] = useState(false)
  // The parent passes a fresh arrow every render; reading it through a ref
  // keeps the effect — and its suspend/resume round trip — from re-running.
  const onChangeRef = useRef(onChange)
  onChangeRef.current = onChange

  useEffect(() => {
    if (!capturing) return

    void window.api.settings.suspendHotkeys(true)

    const finish = (shortcut: string | null) => {
      if (shortcut !== null) onChangeRef.current(shortcut)
      setCapturing(false)
    }

    const onKeyDown = (e: KeyboardEvent) => {
      e.preventDefault()
      e.stopPropagation()

      if (e.key === 'Escape') return finish(null)
      // Bare Backspace/Delete empties the box — the only way to unset one.
      if ((e.key === 'Backspace' || e.key === 'Delete') && modifiers(e).length === 0) {
        return finish('')
      }

      // Keep waiting while only modifier keys are held.
      if (MODIFIER_KEYS.has(e.key)) return
      // Arrives on keyup only; handled there.
      if (e.key === 'PrintScreen') return

      const key = KEY_ALIASES[e.key] ?? (e.key.length === 1 ? e.key.toUpperCase() : e.key)
      finish([...modifiers(e), key].join('+'))
    }

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key !== 'PrintScreen') return
      e.preventDefault()
      e.stopPropagation()
      finish([...modifiers(e), 'PrintScreen'].join('+'))
    }

    const onMouseDown = (e: MouseEvent) => {
      const button = DOM_MOUSE_BUTTONS[e.button]
      // Left and right stay ordinary clicks; left is what started recording.
      if (!button) return
      e.preventDefault()
      e.stopPropagation()
      finish([...modifiers(e), button].join('+'))
    }

    // A side button's release is "back"/"forward" and a middle click can start
    // autoscroll; neither should happen to the settings page.
    const swallowMouse = (e: MouseEvent) => {
      if (DOM_MOUSE_BUTTONS[e.button]) e.preventDefault()
    }

    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('keyup', onKeyUp, true)
    window.addEventListener('mousedown', onMouseDown, true)
    window.addEventListener('mouseup', swallowMouse, true)
    window.addEventListener('auxclick', swallowMouse, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('keyup', onKeyUp, true)
      window.removeEventListener('mousedown', onMouseDown, true)
      window.removeEventListener('mouseup', swallowMouse, true)
      window.removeEventListener('auxclick', swallowMouse, true)
      void window.api.settings.suspendHotkeys(false)
    }
  }, [capturing])

  return (
    <Input
      id={id}
      readOnly
      invalid={invalid}
      className="snap-hotkey-input"
      value={capturing ? t('settings.pressKeys') : value}
      placeholder={t('settings.notSet')}
      onFocus={() => setCapturing(true)}
      onBlur={() => setCapturing(false)}
      onClick={() => setCapturing(true)}
    />
  )
}
