import { Menu, app, shell, BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { join } from 'node:path'
import { platform } from 'node:process'
import { checkForUpdates } from './updater'
import { openLogsFolder } from './logger'

/** Sends a renderer-side command; the UI owns what each one means. */
function send(command: string): void {
  BrowserWindow.getFocusedWindow()?.webContents.send('menu:command', command)
}

export function buildMenu(): void {
  const isMac = platform === 'darwin'

  const template: MenuItemConstructorOptions[] = [
    ...(isMac
      ? ([
          {
            label: app.getName(),
            submenu: [
              { role: 'about' },
              { type: 'separator' },
              { label: 'Settings…', accelerator: 'Cmd+,', click: () => send('settings') },
              { type: 'separator' },
              { role: 'services' },
              { type: 'separator' },
              { role: 'hide' },
              { role: 'hideOthers' },
              { role: 'unhide' },
              { type: 'separator' },
              { role: 'quit' }
            ]
          }
        ] as MenuItemConstructorOptions[])
      : []),
    {
      label: 'File',
      submenu: [
        { label: 'New chat', accelerator: 'CmdOrCtrl+N', click: () => send('newChat') },
        { label: 'New design', accelerator: 'CmdOrCtrl+Shift+D', click: () => send('newDesign') },
        { label: 'Message the code agent', accelerator: 'CmdOrCtrl+Shift+T', click: () => send('agentTask') },
        { type: 'separator' },
        { label: 'Open project…', accelerator: 'CmdOrCtrl+O', click: () => send('openProject') },
        { label: 'Import model…', click: () => send('importModel') },
        { type: 'separator' },
        ...(isMac ? [] : ([{ label: 'Settings', accelerator: 'Ctrl+,', click: () => send('settings') }] as MenuItemConstructorOptions[])),
        isMac ? { role: 'close' } : { role: 'quit' }
      ]
    },
    {
      label: 'Edit',
      submenu: [
        { role: 'undo' },
        { role: 'redo' },
        { type: 'separator' },
        { role: 'cut' },
        { role: 'copy' },
        { role: 'paste' },
        { role: 'selectAll' }
      ]
    },
    {
      label: 'View',
      submenu: [
        { label: 'Chat', accelerator: 'CmdOrCtrl+1', click: () => send('goChat') },
        { label: 'Code', accelerator: 'CmdOrCtrl+2', click: () => send('goCode') },
        { label: 'Design', accelerator: 'CmdOrCtrl+3', click: () => send('goDesign') },
        { label: 'Models', accelerator: 'CmdOrCtrl+4', click: () => send('goModels') },
        { type: 'separator' },
        { label: 'Command palette', accelerator: 'CmdOrCtrl+K', click: () => send('palette') },
        { label: 'Toggle sidebar', accelerator: 'CmdOrCtrl+B', click: () => send('toggleSidebar') },
        // Not CmdOrCtrl+Tab: on macOS ⌘⇥ belongs to the OS app switcher.
        { label: 'Next workspace', accelerator: 'Control+Tab', click: () => send('nextMode') },
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        // Not the `zoomIn`/`zoomOut`/`resetZoom` roles: those set the WebContents
        // zoom directly, and the next settings change re-applied
        // `appearance.uiScale` over the top of it. One zoom, one owner.
        // Plus is Shift+= on most layouts; Ctrl+= — what people actually press,
        // and what browsers accept — is handled in the renderer (App.tsx),
        // because a hidden menu item's accelerator does not fire on Windows.
        { label: 'Zoom in', accelerator: 'CmdOrCtrl+Plus', click: () => send('zoomIn') },
        { label: 'Zoom out', accelerator: 'CmdOrCtrl+-', click: () => send('zoomOut') },
        { label: 'Actual size', accelerator: 'CmdOrCtrl+0', click: () => send('zoomReset') },
        { type: 'separator' },
        { role: 'togglefullscreen' }
      ]
    },
    {
      label: 'Model',
      submenu: [
        // Not CmdOrCtrl+M: on macOS that is Minimise, in every app.
        { label: 'Switch model…', accelerator: 'CmdOrCtrl+Shift+M', click: () => send('switchModel') },
        { label: 'Unload model', click: () => send('unloadModel') },
        { type: 'separator' },
        { label: 'Run benchmark', click: () => send('benchmark') },
        { label: 'Re-run first-time setup', click: () => send('onboarding') }
      ]
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        { label: 'Check for Updates…', click: () => void checkForUpdates(true) },
        { type: 'separator' },
        // What a bug report needs: main.log and the llama-server logs.
        { label: 'Open Logs Folder', click: () => void openLogsFolder() },
        { type: 'separator' },
        { label: 'llama.cpp releases', click: () => void shell.openExternal('https://github.com/ggml-org/llama.cpp/releases') },
        { label: 'GGUF models on Hugging Face', click: () => void shell.openExternal('https://huggingface.co/models?library=gguf') },
        // Only a packaged build carries the notices; `npm run build` writes them to out/.
        ...(app.isPackaged
          ? ([
              { type: 'separator' },
              {
                label: 'Third-Party Notices',
                click: () => void shell.openPath(join(process.resourcesPath, 'THIRD_PARTY_NOTICES.txt'))
              }
            ] as MenuItemConstructorOptions[])
          : [])
      ]
    }
  ]

  Menu.setApplicationMenu(Menu.buildFromTemplate(template))
}
