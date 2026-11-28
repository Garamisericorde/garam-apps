/**
 * Shortcut strings shared by both processes.
 *
 * A shortcut is an Electron accelerator ("Ctrl+Shift+A", "PrintScreen") or, as
 * an extension Electron knows nothing about, a mouse button with optional
 * modifiers ("Mouse4", "Ctrl+MouseMiddle"). Mouse buttons never reach
 * `globalShortcut` or a Menu accelerator — the main process routes them to a
 * low-level mouse hook instead.
 *
 * The left and right buttons are deliberately not bindable: swallowing either
 * system-wide would make the machine unusable.
 */

export const MOUSE_BUTTONS = ['MouseMiddle', 'Mouse4', 'Mouse5'] as const
export type MouseButtonName = (typeof MOUSE_BUTTONS)[number]

/** `MouseEvent.button` -> name. 1 = middle, 3 = back (X1), 4 = forward (X2). */
export const DOM_MOUSE_BUTTONS: Record<number, MouseButtonName> = {
  1: 'MouseMiddle',
  3: 'Mouse4',
  4: 'Mouse5',
}

export interface ParsedShortcut {
  /** The last segment, as written. */
  key: string
  ctrl: boolean
  shift: boolean
  alt: boolean
  /** Set when the key is a mouse button. */
  mouse: MouseButtonName | null
}

export function parseShortcut(shortcut: string): ParsedShortcut | null {
  const parts = shortcut
    .split('+')
    .map((p) => p.trim())
    .filter(Boolean)
  if (parts.length === 0) return null

  const key = parts[parts.length - 1]
  const mods = parts.slice(0, -1).map((m) => m.toLowerCase())
  const mouse = MOUSE_BUTTONS.find((b) => b.toLowerCase() === key.toLowerCase()) ?? null

  return {
    key,
    ctrl: mods.includes('ctrl') || mods.includes('control') || mods.includes('commandorcontrol'),
    shift: mods.includes('shift'),
    alt: mods.includes('alt'),
    mouse,
  }
}

export function isMouseShortcut(shortcut: string): boolean {
  return parseShortcut(shortcut)?.mouse != null
}
