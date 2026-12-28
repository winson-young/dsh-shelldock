/** Browser extension entry: bundled to an IIFE and prepended to the hand-written DSH client module by scripts/build-client.mjs. */
import { createEmulator, encodeKey } from './terminal-core.js'
import * as Tools from './tools.js'
import { EditorProgramPicker } from './program-picker.js'
import { MonitorPanel } from './monitor-view.js'
import { TerminalPanel } from './terminal-view.js'
import { StoragePanel } from './storage-view.js'
import brandIcon from '../../icon.svg'
import STYLE from './ext-style.js'
import POLISH from './polish.css'
import FILE_BROWSER from './file-browser.css'
import { FILE_ICON_STYLE } from './file-icons.js'
import { invalidateFileBrowser, resolveRemotePath, breadcrumbSegments, compactBreadcrumbs } from './file-browser.js'

const ToolsPane = Tools.ToolsPane
window.__ShellDockExt = Object.freeze({
  brandIcon,
  EditorProgramPicker,
  MonitorPanel, TerminalPanel, ToolsPane, StoragePanel, STYLE: STYLE + '\n' + POLISH + '\n' + FILE_BROWSER + '\n' + FILE_ICON_STYLE, invalidateFileBrowser, resolveRemotePath, breadcrumbSegments, compactBreadcrumbs, createEmulator, encodeKey,
  formatBytes: Tools.formatBytes, formatRate: Tools.formatRate, normalizeTransfer: Tools.normalizeTransfer,
  joinRemote: Tools.joinRemote, parentRemote: Tools.parentRemote, arrayBufferToBase64: Tools.arrayBufferToBase64,
})
