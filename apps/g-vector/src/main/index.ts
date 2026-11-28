import { app, BrowserWindow } from 'electron'
import { electronApp, optimizer } from '@electron-toolkit/utils'
import { startManagedWindowsApp, reportUnsavedWork, isManagementBlocked } from '@garam/core'
import { createMainWindow } from './windows/MainWindow'
import { registerIpc, requestUpdateCheckpoint } from './ipc/registerIpc'

// One instance. A second launch focuses the window that already exists rather
// than opening a rival editor over the same documents.
if (!app.requestSingleInstanceLock()) {
  app.quit()
} else {
  let mainWindow: BrowserWindow | null = null

  app.on('second-instance', () => {
    if (isManagementBlocked()) return
    if (!mainWindow || mainWindow.isDestroyed()) return
    if (mainWindow.isMinimized()) mainWindow.restore()
    mainWindow.focus()
  })

  void app.whenReady().then(() => startManagedWindowsApp('g-vector', () => {
    electronApp.setAppUserModelId('com.garam.g-vector')
    app.on('browser-window-created', (_event, window) => {
      optimizer.watchWindowShortcuts(window)
    })

    registerIpc()
    reportUnsavedWork(true)
    mainWindow = createMainWindow()
  }, {
    setEditorEnabled: (enabled) => { if (enabled) mainWindow?.show(); else mainWindow?.hide() },
    beforeRestart: (updating) => updating && mainWindow ? requestUpdateCheckpoint(mainWindow) : Promise.resolve(true),
  }))

  app.on('window-all-closed', () => {
    app.quit()
  })
}
