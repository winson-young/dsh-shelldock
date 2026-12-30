/** Browser extension entry: bundled to an IIFE and prepended to the hand-written DSH client module by scripts/build-client.mjs. */
import { SETTINGS, DEFAULT_SETTINGS, PREVIEW_KEYS, validDisplayValue } from '../shared/settings.js'
import * as i18n from './i18n.js'
import { readDirectoryStream } from './directory-stream.js'
import APPEARANCE from './appearance.css'
import TERMINAL_THEME from './terminal-theme.css'
import TERMINAL_GRID from './terminal-grid.css'
import TERMINAL_PREFERENCES from './terminal-preferences.css'
import { ENCODINGS } from '../shared/terminal-keys.js'
import { shortcutFor, matchesShortcut } from '../shared/shortcuts.js'
import { ShortcutPreferences } from './shortcut-preferences.js'
import SHORTCUTS from './shortcut-preferences.css'
import COMPLETION from './completion.css'
import MOUSE from './terminal-mouse.css'
import { TerminalPreferences } from './terminal-preferences.js'
import { createEmulator, encodeKey } from './terminal-core.js'
import * as Tools from './tools.js'
import { EditorProgramPicker } from './program-picker.js'
import { MonitorPanel } from './monitor-view.js'
import { TerminalPanel } from './terminal-view.js'
import { StoragePanel } from './storage-view.js'
import brandIcon from '../../icon.svg'
import STYLE from './ext-style.js'
import POLISH from './polish.css'
import QUIET from './quiet.css'
import INSTRUMENTS from './quiet-instruments.css'
import COMPOSER from './command-bar.css'
import HISTORY from './command-history.css'
import COMMAND_LIBRARY from './command-library.css'
import COMMAND_DRAFT from './command-draft.css'
import COMMANDS from './commands.css'
import QUIET_TOOLS from './quiet-tools.css'
import WELCOME_STYLE from './welcome.css'
import PALETTE_STYLE from './palette.css'
import { CommandPalette } from './palette.js'
import * as Directory from './host-directory.js'
import DIRECTORY from './host-directory.css'
import { useConnectionBatch } from './connection-batch.js'
import { useCatalogBatch } from './catalog-batch.js'
import { HostActionDialog } from './host-actions.js'
import { AgentOptions, LoginOptions } from './host-access.js'
import { ImportDialog } from './import-dialog.js'
import CONNECTION_BATCH from './connection-batch.css'
import CATALOG_BATCH from './catalog-batch.css'
import { Welcome } from './welcome.js'
import FILE_BROWSER from './file-browser.css'
import FILE_VIEW from './file-view.css'
import FILE_PLACES from './file-places.css'
import FILE_SCAN from './file-scan.css'
import FILE_OPERATIONS from './file-operations.css'
import { selectedRemotePath } from './file-link.js'
import { FILE_ICON_STYLE } from './file-icons.js'
import { disposeFilePane, invalidateFileBrowser, resolveRemotePath, breadcrumbSegments, compactBreadcrumbs } from './file-browser.js'

const ToolsPane = Tools.ToolsPane
window.__ShellDockExt = Object.freeze({
  readDirectoryStream, brandIcon, SETTINGS, DEFAULT_SETTINGS, PREVIEW_KEYS, validDisplayValue, ENCODINGS, shortcutFor, matchesShortcut, ShortcutPreferences, TerminalPreferences, i18n, Welcome, CommandPalette,
  EditorProgramPicker, Directory, useConnectionBatch, useCatalogBatch, HostActionDialog, AgentOptions, LoginOptions, ImportDialog,
  MonitorPanel, TerminalPanel, ToolsPane, StoragePanel,
  STYLE: [STYLE, POLISH, FILE_BROWSER, FILE_ICON_STYLE, APPEARANCE, TERMINAL_THEME, QUIET, INSTRUMENTS, QUIET_TOOLS, WELCOME_STYLE, PALETTE_STYLE, COMPOSER, HISTORY, TERMINAL_GRID, TERMINAL_PREFERENCES, SHORTCUTS, COMPLETION, MOUSE, DIRECTORY, CONNECTION_BATCH, CATALOG_BATCH, FILE_VIEW, FILE_PLACES, FILE_SCAN, FILE_OPERATIONS, COMMAND_LIBRARY, COMMAND_DRAFT, COMMANDS].join('\n'),
  selectedRemotePath, disposeFilePane, invalidateFileBrowser, resolveRemotePath, breadcrumbSegments, compactBreadcrumbs, createEmulator, encodeKey,
  formatBytes: Tools.formatBytes, formatRate: Tools.formatRate, normalizeTransfer: Tools.normalizeTransfer,
  joinRemote: Tools.joinRemote, parentRemote: Tools.parentRemote, arrayBufferToBase64: Tools.arrayBufferToBase64,
})
