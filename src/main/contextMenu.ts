import { Menu, clipboard, shell, type BrowserWindow, type MenuItemConstructorOptions } from 'electron'
import { isSafeExternalHref } from '@shared/links'

/**
 * The right-click menu for text: cut, copy, paste, and the spell checker's
 * suggestions.
 *
 * There was none at all. Spell checking was switched on, so misspelled words
 * got a red underline — and no way to fix them; copying a sentence from an
 * answer or pasting into the composer worked only by keyboard.
 *
 * Rows, messages and files have their own menus in the renderer; a page that
 * handles `contextmenu` itself cancels the event, and this never fires.
 */
export function attachContextMenu(win: BrowserWindow): void {
  win.webContents.on('context-menu', (_event, params) => {
    const items: MenuItemConstructorOptions[] = []
    const separator = (): void => {
      if (items.length && items[items.length - 1].type !== 'separator') items.push({ type: 'separator' })
    }

    if (params.misspelledWord) {
      for (const word of params.dictionarySuggestions.slice(0, 6)) {
        items.push({ label: word, click: () => win.webContents.replaceMisspelling(word) })
      }
      if (!params.dictionarySuggestions.length) items.push({ label: 'No Guesses Found', enabled: false })
      items.push({
        label: 'Add to Dictionary',
        click: () => win.webContents.session.addWordToSpellCheckerDictionary(params.misspelledWord)
      })
      separator()
    }

    if (params.linkURL && isSafeExternalHref(params.linkURL)) {
      items.push(
        { label: 'Open Link in Browser', click: () => void shell.openExternal(params.linkURL) },
        { label: 'Copy Link', click: () => clipboard.writeText(params.linkURL) }
      )
      separator()
    }

    const flags = params.editFlags
    if (params.isEditable) {
      items.push(
        { role: 'undo', enabled: flags.canUndo },
        { role: 'redo', enabled: flags.canRedo },
        { type: 'separator' },
        { role: 'cut', enabled: flags.canCut },
        { role: 'copy', enabled: flags.canCopy },
        { role: 'paste', enabled: flags.canPaste },
        { type: 'separator' },
        { role: 'selectAll', enabled: flags.canSelectAll }
      )
    } else if (params.selectionText.trim()) {
      items.push({ role: 'copy', enabled: flags.canCopy })
    }

    while (items.length && items[items.length - 1].type === 'separator') items.pop()
    if (items.length) Menu.buildFromTemplate(items).popup({ window: win })
  })
}
