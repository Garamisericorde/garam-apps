import { BrowserWindow, screen } from 'electron'
import { join } from 'path'
import { is } from '@electron-toolkit/utils'
import { logger } from '../logging/logger'

/*
 * Wide enough for a line of text beside the dot.
 *
 * The window is transparent and click-through, so the extra room costs nothing
 * when there is nothing to say — but it has to exist in advance: what the
 * recorder did has to be readable while a game is in the foreground, and the
 * app's own window is behind it at exactly that moment.
 */
const WIDTH = 420
const HEIGHT = 26
const MARGIN = 4

/**
 * Pushed down the left edge to clear Steam's frame counter, which claims the
 * very top-left corner and would otherwise sit on top of this.
 */
const TOP_OFFSET = 18

/**
 * A small always-on-top dot showing whether capture is running. It is
 * click-through, so it never gets in the way of whatever is being recorded.
 */
export class OverlayWindow {
  private win: BrowserWindow | null = null

  create(): void {
    if (this.win && !this.win.isDestroyed()) return

    // Top-left, measured from the work area rather than the screen size so it
    // lands correctly on a secondary monitor and above a taskbar.
    const { x: workX, y: workY } = screen.getPrimaryDisplay().workArea

    this.win = new BrowserWindow({
      width: WIDTH,
      height: HEIGHT,
      x: workX + MARGIN,
      y: workY + TOP_OFFSET,
      frame: false,
      transparent: true,
      alwaysOnTop: true,
      skipTaskbar: true,
      focusable: false,
      hasShadow: false,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      show: false,
      webPreferences: {
        preload: join(__dirname, '../preload/index.js'),
        nodeIntegration: false,
        contextIsolation: true,
        sandbox: false,
      },
    })

    // Mouse events pass straight through to whatever is underneath
    const win = this.win
    win.setIgnoreMouseEvents(true)
    // Configure stacking once, before showing the window. Reasserting it on a
    // timer needlessly changes the desktop window stack while a game presents.
    // The native always-on-top flag maintains the badge without that polling.
    this.configureStacking()

    if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
      void this.win.loadURL(`${process.env['ELECTRON_RENDERER_URL']}#/overlay`)
    } else {
      void this.win.loadFile(join(__dirname, '../renderer/index.html'), { hash: '/overlay' })
    }

    win.once('ready-to-show', () => {
      // Disabling the badge while it loads must not show a replacement window
      // when the old renderer eventually finishes.
      if (this.win !== win || win.isDestroyed()) return
      win.showInactive()
      logger.info('Overlay window shown')
    })
    win.once('closed', () => {
      if (this.win === win) this.win = null
    })
  }

  /**
   * Claim the top of the window stack.
   *
   * 'screen-saver' is the highest level Electron exposes and the only one that
   * clears borderless-fullscreen games; setVisibleOnAllWorkspaces keeps it from
   * being left behind on a virtual-desktop switch.
   */
  private configureStacking(): void {
    if (!this.win || this.win.isDestroyed()) return
    this.win.setAlwaysOnTop(true, 'screen-saver')
    this.win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true })
  }

  /** A disabled badge owns no transparent compositor surface or renderer. */
  setVisible(visible: boolean): void {
    if (visible) {
      this.create()
      return
    }
    this.destroy()
  }

  destroy(): void {
    const win = this.win
    this.win = null
    if (win && !win.isDestroyed()) {
      win.destroy()
      logger.info('Overlay window destroyed')
    }
  }
}
