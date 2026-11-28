import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const { windows, MockWindow } = vi.hoisted(() => {
  class MockWindow {
    destroyed = false
    events = new Map<string, () => void>()
    setIgnoreMouseEvents = vi.fn()
    setAlwaysOnTop = vi.fn()
    setVisibleOnAllWorkspaces = vi.fn()
    showInactive = vi.fn()
    loadFile = vi.fn()
    loadURL = vi.fn()
    isDestroyed = () => this.destroyed
    once = (name: string, callback: () => void) => this.events.set(name, callback)
    destroy = vi.fn(() => {
      this.destroyed = true
      this.events.get('closed')?.()
    })
    constructor() { windows.push(this) }
  }
  const windows: MockWindow[] = []
  return { windows, MockWindow }
})

vi.mock('electron', () => ({
  BrowserWindow: MockWindow,
  screen: { getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0 } }) },
}))
vi.mock('@electron-toolkit/utils', () => ({ is: { dev: false } }))
vi.mock('../app/main/logging/logger', () => ({ logger: { info: vi.fn() } }))

import { OverlayWindow } from '../app/main/overlay/OverlayWindow'

describe('recording badge lifecycle', () => {
  beforeEach(() => {
    windows.length = 0
    vi.useFakeTimers()
  })
  afterEach(() => vi.useRealTimers())

  it('sets stacking once before showing and never polls the desktop window stack', () => {
    const overlay = new OverlayWindow()
    overlay.create()
    const win = windows[0]
    expect(win.setAlwaysOnTop).toHaveBeenCalledWith(true, 'screen-saver')
    expect(win.showInactive).not.toHaveBeenCalled()
    win.events.get('ready-to-show')?.()
    expect(win.showInactive).toHaveBeenCalledOnce()
    vi.advanceTimersByTime(5 * 60 * 1000)
    expect(win.setAlwaysOnTop).toHaveBeenCalledOnce()
    expect(vi.getTimerCount()).toBe(0)
  })

  it('destroys the transparent window when disabled and recreates it on demand', () => {
    const overlay = new OverlayWindow()
    overlay.create()
    overlay.setVisible(false)
    expect(windows[0].destroy).toHaveBeenCalledOnce()
    overlay.setVisible(true)
    expect(windows).toHaveLength(2)
    windows[1].events.get('ready-to-show')?.()
    expect(windows[1].showInactive).toHaveBeenCalledOnce()
    overlay.destroy()
    overlay.destroy()
    expect(windows[1].destroy).toHaveBeenCalledOnce()
  })

  it('ignores readiness from a disabled window while its replacement loads', () => {
    const overlay = new OverlayWindow()
    overlay.create()
    overlay.setVisible(false)
    overlay.setVisible(true)
    windows[0].events.get('ready-to-show')?.()
    expect(windows[0].showInactive).not.toHaveBeenCalled()
    expect(windows[1].showInactive).not.toHaveBeenCalled()
    windows[1].events.get('ready-to-show')?.()
    expect(windows[1].showInactive).toHaveBeenCalledOnce()
  })

  it('does not create a window when an already disabled badge is disabled again', () => {
    const overlay = new OverlayWindow()
    overlay.setVisible(false)
    expect(windows).toHaveLength(0)
    overlay.setVisible(true)
    overlay.setVisible(true)
    expect(windows).toHaveLength(1)
    expect(windows[0].showInactive).not.toHaveBeenCalled()
  })
})
