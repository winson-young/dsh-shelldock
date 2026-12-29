/* ShellDock browser face. Loaded by the DSH client module loader; no host-private imports. */
(function () {
  "use strict";
  if (typeof window === "undefined" || !window.__ModuleLoader__) return;
  window.__ModuleLoader__.load({
    id: "@local/shelldock",
    factory(require) {
      const React = require("react");
      const h = React.createElement;
      const { useState, useEffect, useRef, useMemo, useCallback } = React;
      const PANEL_ID = "shelldock";
      const API_BASE = "/shelldock/api";
      const GROUP_TITLES = { general: "通用", layout: "布局与关闭", terminal: "终端", transfer: "传输", monitor: "网络监控" };
      const TOOLS = [
        { id: "files", label: "文件", min: 420, hint: "远端文件工作区尚未连接" },
        { id: "transfers", label: "传输", min: 360, hint: "暂无传输队列" },
        { id: "tunnels", label: "隧道", min: 340, hint: "暂无端口转发规则" },
        { id: "processes", label: "进程", min: 320, hint: "暂无远端进程快照" },
        { id: "network", label: "网络", min: 300, hint: "暂无网络连接数据" },
        { id: "commands", label: "命令", min: 280, hint: "暂无快捷命令" },
      ];
      const SLOT_IDS = ["lt", "lb", "rt", "rb", "bottom"];
      const BLOCK_IDS = ["monitor", "sessions", "tools"];
      const BLOCK_LABELS = { monitor: "当前会话监控", sessions: "会话与连接", tools: "工具面板" };
      const SLOT_LABELS = { lt: "终端左上", lb: "终端左下", rt: "终端右上", rb: "终端右下", bottom: "终端下方" };
      const BLOCK_SLOTS = { monitor: ["lt", "lb", "rt", "rb"], sessions: ["lt", "lb", "rt", "rb"], tools: ["bottom", "rt", "rb"] };
      const DEFAULT_SLOTS = { monitor: "lb", sessions: "lt", tools: "rt" };
      const DEFAULT_LAYOUT = { leftWidth: 280, rightWidth: 560, monitorHeight: 190, terminalHeight: 380, activeTool: "files", slots: { ...DEFAULT_SLOTS }, toolsCollapsed: false, toolsSavedHeight: 300, toolsDockWidth: null, dockHidden: false };
      const LAYOUT_PRESETS = Object.freeze([
        { id: "blueprint", label: "面板在下", slots: Object.freeze({ monitor: "lt", sessions: "lb", tools: "bottom" }) },
        { id: "sessions-up", label: "会话列表在上", slots: Object.freeze({ monitor: "lb", sessions: "lt", tools: "bottom" }) },
        { id: "tools-right", label: "面板在右", slots: Object.freeze({ ...DEFAULT_SLOTS }) },
        { id: "monitor-right", label: "监控在右", slots: Object.freeze({ monitor: "rt", sessions: "lt", tools: "bottom" }) },
      ]);
      const DOCK_STRIP_WIDTH = 40;
      function validSlots(raw) {
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
        if (Object.keys(raw).length !== BLOCK_IDS.length || BLOCK_IDS.some(block => !Object.hasOwn(raw, block))) return false;
        const used = new Set();
        for (const block of BLOCK_IDS) { const slot = raw[block]; if (!BLOCK_SLOTS[block].includes(slot) || used.has(slot)) return false; used.add(slot); }
        return true;
      }
      function normalizeSlots(raw) { return validSlots(raw) ? { monitor: raw.monitor, sessions: raw.sessions, tools: raw.tools } : { ...DEFAULT_SLOTS }; }
      function sameSlots(a, b) { return BLOCK_IDS.every(block => a && b && a[block] === b[block]); }
      function matchPreset(layout) { const slots = normalizeSlots(layout && layout.slots); return LAYOUT_PRESETS.find(preset => sameSlots(slots, preset.slots)) || null; }
      function moveBlock(layout, block, target) {
        if (!BLOCK_IDS.includes(block)) return { ok: false, reason: t("未知的区块") };
        if (!Object.hasOwn(BLOCK_SLOTS, block) || !BLOCK_SLOTS[block].includes(target)) return { ok: false, reason: (t(BLOCK_LABELS[block]) || t("该区块")) + t("不能放到") + (t(SLOT_LABELS[target]) || t("该位置")) };
        const slots = normalizeSlots(layout && layout.slots);
        const source = slots[block];
        if (source === target) return { ok: true, changed: false, slots };
        const occupant = BLOCK_IDS.find(item => slots[item] === target);
        if (!occupant) { slots[block] = target; return { ok: true, changed: true, slots, moved: block }; }
        if (BLOCK_SLOTS[occupant].includes(source)) { slots[block] = target; slots[occupant] = source; return { ok: true, changed: true, slots, moved: block, swapped: occupant }; }
        const occupied = new Set(Object.values(slots));
        const free = SLOT_IDS.find(slot => !occupied.has(slot) && BLOCK_SLOTS[occupant].includes(slot));
        if (!free) return { ok: false, reason: t(SLOT_LABELS[target]) + t("已被") + t(BLOCK_LABELS[occupant]) + t("占用，且没有可接纳它的空位") };
        slots[block] = target;
        slots[occupant] = free;
        return { ok: true, changed: true, slots, moved: block, evicted: occupant, evictedTo: free };
      }
      const DISMISSED_SETTINGS_KEY = "shelldock.dismissedUnknownSettings.v1";
      function readDismissedSettings() {
        try {
          const keys = JSON.parse(window.localStorage.getItem(DISMISSED_SETTINGS_KEY));
          if (Array.isArray(keys)) return new Set(keys.filter(key => typeof key === "string"));
        } catch {}
        return new Set();
      }
      function rememberDismissedSettings(previous, keys) {
        const next = new Set([...readDismissedSettings(), ...previous, ...keys]);
        try {
          window.localStorage.setItem(DISMISSED_SETTINGS_KEY, JSON.stringify([...next]));
          return { next, saved: true };
        } catch { return { next, saved: false }; }
      }
      function isUnknownSetting(warning) { return warning.code === "UNKNOWN_SETTING" && typeof warning.key === "string" && warning.key.length > 0; }
      function recoveryNotices(warnings, dismissed) {
        const unknown = new Set(); const important = [];
        for (const warning of warnings) {
          if (isUnknownSetting(warning)) {
            if (!dismissed.has(warning.key)) unknown.add(warning.key);
          } else important.push(warning);
        }
        return { unknown: [...unknown], important };
      }
      /* Kept in sync with src/shared/settings.js; tests assert equality. */
      const { SETTINGS: SETTINGS_META, DEFAULT_SETTINGS, i18n } = window.__ShellDockExt;
      const { t, hostMessage } = i18n;
      // Slot metadata can be read before the workbench mounts. SQLite wins once loaded.
      i18n.setLanguage(i18n.resolveLanguage(i18n.readDisplayModes(window)["general.language"], window.navigator?.language));
      // Keep local validation IDs and host errors separate from user-provided text.
      function errorText(error) {
        return typeof error === "string" ? t(error) : hostMessage(error.rawMessage) || error.message;
      }
      const TOOL_MIN = Object.freeze(Object.fromEntries(TOOLS.map(tool => [tool.id, tool.min])));
      const clamp = (n, min, max) => Math.min(max, Math.max(min, Math.round(n)));
      const RIGHT_WIDTH_MAX = 960;
      function normalizeLayoutWidths(layout, toolId = layout.activeTool) {
        const toolMin = TOOL_MIN[toolId] ?? TOOL_MIN.files;
        return { ...layout, rightWidth: clamp(layout.rightWidth, toolMin, RIGHT_WIDTH_MAX) };
      }

      /* Pure policy helpers: unit-testable and shared by the eventual real session/transport layer. */
      function isActiveSession(session) { return session.status === "connected" || session.status === "connecting"; }
      function shouldActivateNewTab(settings, sessions) { return settings["layout.autoSelectNewTab"] === true || !sessions.some(isActiveSession); }
      function evaluateClose(intent, settings, sessions, options = {}) {
        const active = sessions.filter(isActiveSession);
        if (intent === "tab") {
          const target = sessions.find(session => session.id === options.targetId);
          if (!target || !isActiveSession(target)) return { ask: false, behavior: "close", targetIds: [] };
          if (!settings["layout.confirmCloseSession"]) return { ask: false, behavior: "disconnect-target", targetIds: [target.id] };
          return { ask: true, behavior: "confirm-then-disconnect-target", count: 1, targetIds: [target.id], message: t("关闭该 SSH 会话将终止它的传输并清理句柄，不影响其它会话。") };
        }
        if (intent === "window" && options.trayAvailable === true && options.hideToTray === true) return { ask: false, behavior: "hide-to-tray", targetIds: [] };
        const effectiveIntent = intent === "window" && !(options.trayAvailable === true && options.hideToTray === true) ? "exit-fallback" : intent;
        if (effectiveIntent === "window-or-exit" || effectiveIntent === "exit" || effectiveIntent === "window" || effectiveIntent === "exit-fallback") {
          const local = Number.isInteger(options.localRunningInstances) ? Math.max(0, options.localRunningInstances) : 0;
          const count = Math.max(active.length, local);
          const wantAsk = (settings["layout.confirmCloseWindow"] === true && active.length > 0) || (effectiveIntent !== "window" && local > 0);
          return { ask: wantAsk, behavior: "confirm-exit", count, targetIds: active.map(session => session.id), message: count > 0 ? count + t(" 个本地运行实例或活动会话将结束；可以取消或确认终止。") : "" };
        }
        return { ask: false, behavior: "none", targetIds: [] };
      }
      const GRID_GAP = 3, SEPARATOR_SIZE = 10;
      const GRID_OVERHEAD = GRID_GAP * 2 + SEPARATOR_SIZE;
      function solveGeometry(viewportWidth, layout) {
        const overhead = GRID_OVERHEAD, leftMin = 240, leftMax = 420;
        const tool = Object.hasOwn(TOOL_MIN, layout.activeTool) ? layout.activeTool : "files";
        const minRight = TOOL_MIN[tool];
        const desiredLeft = clamp(layout.leftWidth, leftMin, leftMax);
        if (viewportWidth < leftMin + overhead + minRight) return { stacked: true, leftWidth: Math.max(0, viewportWidth), rightWidth: Math.max(0, viewportWidth), minRight };
        const rightAvailable = Math.max(minRight, viewportWidth - overhead - desiredLeft);
        const actualRight = Math.min(Math.max(layout.rightWidth, minRight), rightAvailable);
        const leftWidth = clamp(Math.min(desiredLeft, viewportWidth - overhead - minRight), leftMin, leftMax);
        return { stacked: false, leftWidth, rightWidth: viewportWidth - overhead - leftWidth, minRight };
      }
      const TOOLS_PANEL_MIN_HEIGHT = 300;
      function solvePanelHeights(gridHeight, layout) {
        const available = Math.max(0, Math.floor(Number(gridHeight) || 0));
        const terminalMin = 300, terminalHardMax = 1600, monitorMin = 110, monitorHardMax = 640;
        // Keep the same drag target and two gaps on both axes.
        const terminalMax = Math.max(terminalMin, Math.min(terminalHardMax, available - GRID_OVERHEAD - TOOLS_PANEL_MIN_HEIGHT));
        const monitorMax = Math.max(monitorMin, Math.min(monitorHardMax, available - GRID_OVERHEAD - 140));
        const desiredTerminal = clamp(Number(layout && layout.terminalHeight) || terminalMin, terminalMin, terminalHardMax);
        const desiredMonitor = clamp(Number(layout && layout.monitorHeight) || monitorMin, monitorMin, monitorHardMax);
        return { terminalHeight: Math.min(desiredTerminal, terminalMax), terminalMax, monitorHeight: Math.min(desiredMonitor, monitorMax), monitorMax, toolsMinHeight: TOOLS_PANEL_MIN_HEIGHT };
      }
      function solveLayout(layout, viewportWidth, gridHeight) {
        const base = { ...DEFAULT_LAYOUT, ...(layout || {}), slots: normalizeSlots(layout && layout.slots) };
        const slots = base.slots;
        const toolId = Object.hasOwn(TOOL_MIN, base.activeTool) ? base.activeTool : "files";
        const activeTool = TOOLS.find(tool => tool.id === toolId) || TOOLS[0];
        const blockAt = slot => BLOCK_IDS.find(block => slots[block] === slot) || null;
        const leftBlocks = ["lt", "lb"].map(blockAt).filter(Boolean);
        const dockBlocks = ["rt", "rb"].map(blockAt).filter(Boolean);
        const hasLeft = leftBlocks.length > 0;
        const dockPresent = dockBlocks.length > 0;
        const dockHidden = dockPresent && base.dockHidden === true;
        const dockVisible = dockPresent && !dockHidden;
        const showTools = slots.tools;
        const bottomTools = showTools === "bottom";
        const toolsCollapsed = base.toolsCollapsed === true;
        const panel = solvePanelHeights(gridHeight, base);
        const viewport = Math.max(0, Math.floor(Number(viewportWidth) || 0));
        const grid = Math.max(0, Math.floor(Number(gridHeight) || 0));
        const toolMin = TOOL_MIN[toolId] || TOOL_MIN.files;
        let stacked, leftWidth = 0, dockWidth = 0, columns;
        if (dockVisible) {
          const dockMin = dockBlocks.includes("tools") ? toolMin : 280;
          const mainMin = bottomTools ? toolMin : Math.max(300, 0);
          const overhead = hasLeft ? GRID_OVERHEAD * 2 : GRID_OVERHEAD;
          const minTotal = (hasLeft ? 240 : 0) + overhead + mainMin + dockMin;
          stacked = viewport < minTotal;
          if (!stacked) {
            const available = viewport - overhead;
            const desiredLeft = hasLeft ? clamp(base.leftWidth, 240, 420) : 0;
            leftWidth = hasLeft ? clamp(Math.min(desiredLeft, available - mainMin - dockMin), 240, 420) : 0;
            const remaining = available - leftWidth;
            // A null width follows the workspace until the user resizes the dock.
            const autoWidth = bottomTools ? 460 : clamp(Math.round(remaining * 0.43 / 10) * 10, 460, 830);
            const desiredDock = clamp(base.toolsDockWidth ?? autoWidth, dockMin, RIGHT_WIDTH_MAX);
            dockWidth = clamp(Math.min(desiredDock, remaining - mainMin), dockMin, RIGHT_WIDTH_MAX);
            columns = hasLeft ? leftWidth + "px " + SEPARATOR_SIZE + "px minmax(0,1fr) " + SEPARATOR_SIZE + "px " + dockWidth + "px" : "minmax(0,1fr) " + SEPARATOR_SIZE + "px " + dockWidth + "px";
          }
        } else if (dockHidden) {
          const stripCost = DOCK_STRIP_WIDTH + GRID_GAP;
          if (hasLeft) {
            const geo = solveGeometry(Math.max(0, viewport - stripCost), base);
            stacked = geo.stacked; leftWidth = geo.leftWidth;
            columns = stacked ? undefined : leftWidth + "px " + SEPARATOR_SIZE + "px minmax(0,1fr) " + DOCK_STRIP_WIDTH + "px";
          } else {
            const minMain = bottomTools ? toolMin : 300;
            stacked = viewport < minMain + stripCost;
            columns = stacked ? undefined : "minmax(0,1fr) " + DOCK_STRIP_WIDTH + "px";
          }
        } else if (hasLeft) {
          const geo = solveGeometry(viewport, base);
          stacked = geo.stacked; leftWidth = geo.leftWidth;
          columns = stacked ? undefined : leftWidth + "px " + SEPARATOR_SIZE + "px minmax(0,1fr)";
        } else {
          const minMain = bottomTools ? toolMin : 300;
          stacked = viewport < minMain;
          columns = stacked ? undefined : "minmax(0,1fr)";
        }
        const leftRows = leftBlocks.length === 0 ? null : leftBlocks.length === 1 ? (leftBlocks[0] === "monitor" ? panel.monitorHeight + "px" : "minmax(0,1fr)") : (slots.monitor === "lt" ? panel.monitorHeight + "px " + SEPARATOR_SIZE + "px minmax(0,1fr)" : "minmax(0,1fr) " + SEPARATOR_SIZE + "px " + panel.monitorHeight + "px");
        let dockMonitorMax = 110;
        if (dockBlocks.includes("monitor")) { const otherMin = dockBlocks.includes("tools") ? (toolsCollapsed ? 44 : TOOLS_PANEL_MIN_HEIGHT) : 140; dockMonitorMax = Math.max(110, Math.min(640, grid - GRID_OVERHEAD - otherMin)); }
        const dockMonitorHeight = Math.min(panel.monitorHeight, dockMonitorMax);
        const rowFor = (block, isTop) => { if (block === "monitor") return dockMonitorHeight + "px"; if (block === "tools") return toolsCollapsed ? "auto" : "minmax(300px,1fr)"; if (block === "sessions") return dockBlocks.length > 1 ? "minmax(140px,1fr)" : "minmax(0,1fr)"; return "minmax(0,1fr)"; }; const dockRows = dockBlocks.length === 0 ? null : dockBlocks.length === 1 ? rowFor(dockBlocks[0], true) : rowFor(blockAt("rt"), true) + " " + SEPARATOR_SIZE + "px " + rowFor(blockAt("rb"), false);
        let mainRows;
        if (bottomTools) mainRows = toolsCollapsed ? "minmax(0,1fr) auto" : panel.terminalHeight + "px " + SEPARATOR_SIZE + "px minmax(0,1fr)";
        else mainRows = "minmax(0,1fr)";
        const bottomToolsHeight = bottomTools ? Math.max(TOOLS_PANEL_MIN_HEIGHT, grid - panel.terminalHeight - GRID_OVERHEAD) : 0;
        return { slots, leftBlocks, dockBlocks, hasLeft, dockPresent, dockHidden, dockVisible, bottomTools, toolsCollapsed, stacked, leftWidth, dockWidth, columns, activeTool, monitorHeight: panel.monitorHeight, dockMonitorHeight, dockMonitorMax, terminalHeight: panel.terminalHeight, terminalMax: panel.terminalMax, monitorMax: panel.monitorMax, leftRows, dockRows, mainRows, bottomToolsHeight, panel };
      }
      function sanitizeLayout(value) {
        const raw = value || {};
        const int = (n, min, max, fallback) => Number.isInteger(n) ? clamp(n, min, max) : fallback;
        const activeTool = typeof raw.activeTool === "string" && Object.hasOwn(TOOL_MIN, raw.activeTool) ? raw.activeTool : DEFAULT_LAYOUT.activeTool;
        return normalizeLayoutWidths({ leftWidth: int(raw.leftWidth, 240, 420, DEFAULT_LAYOUT.leftWidth), rightWidth: int(raw.rightWidth, 280, RIGHT_WIDTH_MAX, DEFAULT_LAYOUT.rightWidth), monitorHeight: int(raw.monitorHeight, 110, 640, DEFAULT_LAYOUT.monitorHeight), terminalHeight: int(raw.terminalHeight, 300, 1600, DEFAULT_LAYOUT.terminalHeight), activeTool, slots: normalizeSlots(raw.slots), toolsCollapsed: raw.toolsCollapsed === true, toolsSavedHeight: int(raw.toolsSavedHeight, 300, 1600, DEFAULT_LAYOUT.toolsSavedHeight), toolsDockWidth: int(raw.toolsDockWidth, 280, RIGHT_WIDTH_MAX, DEFAULT_LAYOUT.toolsDockWidth), dockHidden: raw.dockHidden === true }, activeTool);
      }
      function normalizeBootstrap(data) {
        const warnings = [];
        const settings = { values: { ...DEFAULT_SETTINGS }, revision: 0, warnings: [] };
        if (data && data.settings && data.settings.values) { settings.revision = Number(data.settings.revision) || 0; for (const item of SETTINGS_META) { if (typeof data.settings.values[item.key] === typeof item.defaultValue) settings.values[item.key] = data.settings.values[item.key] } settings.warnings = [...(data.settings.warnings || [])]; warnings.push(...settings.warnings); }
        const layoutWarnings = []; let layout = { ...DEFAULT_LAYOUT, slots: { ...DEFAULT_SLOTS } }; let revision = 0;
        if (data && data.layout && data.layout.value) { revision = Number(data.layout.revision) || 0; for (const key of Object.keys(DEFAULT_LAYOUT)) { const parsed = handlers[key] ? handlers[key](data.layout.value[key]) : undefined; if (parsed !== undefined) layout[key] = parsed } layoutWarnings.push(...(data.layout.warnings || []).map(w => typeof w === "string" ? { message: w } : w)); warnings.push(...layoutWarnings); }
        return { settings, layout: { value: normalizeLayoutWidths(layout), revision, warnings: layoutWarnings }, warnings };
      }
      const handlers = {
        leftWidth: n => Number.isInteger(n) && n >= 240 && n <= 420 ? n : undefined,
        rightWidth: n => Number.isInteger(n) && n >= 280 && n <= 960 ? n : undefined,
        monitorHeight: n => Number.isInteger(n) && n >= 110 && n <= 640 ? n : undefined,
        terminalHeight: n => Number.isInteger(n) && n >= 300 && n <= 1600 ? n : undefined,
        activeTool: s => typeof s === "string" && Object.hasOwn(TOOL_MIN, s) ? s : undefined,
        slots: s => validSlots(s) ? normalizeSlots(s) : undefined,
        toolsCollapsed: b => typeof b === "boolean" ? b : undefined,
        toolsSavedHeight: n => Number.isInteger(n) && n >= 300 && n <= 1600 ? n : undefined,
        toolsDockWidth: n => n === null || Number.isInteger(n) && n >= 280 && n <= 960 ? n : undefined,
        dockHidden: b => typeof b === "boolean" ? b : undefined,
      };

      async function api(path, options = {}) {
        let response;
        const rawBody = Object.hasOwn(options, "rawBody");
        const jsonBody = !rawBody && options.body !== undefined;
        const headers = { ...(jsonBody ? { "Content-Type": "application/json" } : {}), ...(options.headers || {}) };
        try {
          response = await fetch(API_BASE + path, { method: options.method || "GET", credentials: "same-origin", cache: "no-store", headers: Object.keys(headers).length ? headers : undefined, body: rawBody ? options.rawBody : jsonBody ? JSON.stringify(options.body) : undefined, signal: options.signal });
        } catch (error) {
          if (error && error.name === "AbortError") throw error;
          throw Object.assign(new Error(t("无法连接 ShellDock 本地服务，请确认插件宿主已加载")), { code: "NETWORK_ERROR" });
        }
        let data = null; try { data = await response.json(); } catch { /* non-JSON gateway error */ }
        if (!response.ok || !data || data.ok === false) { const info = data && data.error ? data.error : {}; throw Object.assign(new Error(hostMessage(info.message) || t("本地服务返回错误（HTTP ") + response.status + t("）")), { rawMessage: info.message, code: info.code || "HTTP_" + response.status, status: response.status, details: info.details }); }
        return data;
      }

      function BrandIcon({ size = 20, className } = {}) {
        return h("img", { src: window.__ShellDockExt.brandIcon, width: size, height: size, className, alt: "", "aria-hidden": true, draggable: false });
      }
      function Icon({ size = 18 }) { return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true }, h("path", { d: "M3 15c3-1 4-5 7-5s4 3 7 2 3-5 4-7", stroke: "currentColor", strokeWidth: "1.7", strokeLinecap: "round" }), h("path", { d: "M3 19h18M5 19v-4m0 0h9l2-4H5v4Z", stroke: "currentColor", strokeWidth: "1.7", strokeLinejoin: "round" })); }

      const STYLE = `
.sd-root{--sd-bg:var(--dsw-alias-bg-base,#0c131d);--sd-panel:var(--dsw-alias-bg-layer-1,#121c2a);--sd-panel2:var(--dsw-alias-bg-layer-2,#172435);--sd-border:var(--dsw-alias-border-l3,#29394d);--sd-text:var(--dsw-alias-label-primary,#e7eef6);--sd-muted:var(--dsw-alias-label-secondary,#93a7bc);--sd-accent:#24bfa8;--sd-accent2:#62cbe8;--sd-danger:#ff7d87;--sd-warn:#f0b965;--sd-field:var(--dsw-alias-bg-layer-2,#101b24);--sd-focus:var(--dsw-alias-state-business-primary,#7bd9ff);background:var(--sd-bg);color:var(--sd-text);height:100%;min-height:0;overflow:auto;box-sizing:border-box;font-family:var(--dsh-font-family-text,ui-sans-serif,system-ui,"Segoe UI",sans-serif);position:relative;isolation:isolate}
.sd-root *,.sd-root *:before,.sd-root *:after{box-sizing:border-box}
.sd-root button,.sd-root input,.sd-root select{font:inherit}
.sd-root button{cursor:pointer}.sd-root button:disabled{cursor:not-allowed;opacity:.48}
.sd-root :focus-visible{outline:2px solid var(--sd-focus);outline-offset:2px}
.sd-root[data-reduce-motion="true"] *{transition:none!important;animation:none!important}
.sd-shell{position:relative;height:100%;min-height:0;box-sizing:border-box;padding:14px 16px 18px;display:flex;flex-direction:column;gap:12px;min-width:0}
.sd-top{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
        .sd-top{position:relative;flex:none}
        .sd-floating{position:absolute;z-index:80;top:calc(100% + 6px);right:0;width:min(620px,100%);max-height:max(120px,calc(100dvh - 180px));overflow:auto;border-radius:15px;box-shadow:0 18px 40px #0008}
        .sd-floating .sd-key-help{background:var(--sd-panel2,#172435)}

.sd-brand{display:flex;align-items:center;gap:10px;min-width:0}.sd-mark{display:block;flex:none}
.sd-title{margin:0;font-size:17px;letter-spacing:.04em;font-weight:680}.sd-sub{font-size:11px;color:var(--sd-muted);letter-spacing:.06em;margin-top:2px}
.sd-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sd-badge,.sd-pill{display:inline-flex;align-items:center;gap:6px;border:1px solid var(--sd-border);border-radius:999px;padding:4px 9px;font-size:11px;color:var(--sd-muted);background:#ffffff05;white-space:nowrap}
.sd-dot{width:7px;height:7px;border-radius:50%;display:inline-block;background:var(--sd-muted);flex:none}.sd-dot.ok{background:var(--sd-accent);box-shadow:0 0 0 3px #24bfa822}.sd-dot.warn{background:var(--sd-warn)}
.sd-btn{border:1px solid var(--sd-border);background:var(--sd-panel2);color:var(--sd-text);border-radius:8px;padding:7px 11px;font-size:12px;display:inline-flex;align-items:center;gap:6px;transition:background .15s,border-color .15s}.sd-btn:hover:not(:disabled){border-color:#4b6a82;background:#20344a}.sd-btn.primary{background:linear-gradient(135deg,#168d83,#1688a8);border-color:#2bbfb8;color:white}.sd-btn.ghost{background:transparent}.sd-btn.danger{border-color:#87414a;color:var(--sd-danger)}
.sd-banner{border:1px solid #625234;background:#f0b96514;border-radius:10px;padding:9px 12px;font-size:12px;color:#f6d394;display:flex;gap:8px;align-items:flex-start}.sd-banner.error{border-color:#7f3440;color:#ffc1c7;background:#ff7d8714}
.sd-grid{display:grid;gap:${GRID_GAP}px;flex:1;min-height:560px;align-items:stretch}.sd-grid.stacked{grid-template-columns:minmax(0,1fr)!important;min-height:0}
.sd-grid.stacked .sd-split{display:none}.sd-grid.stacked .sd-column{min-height:0;height:auto}.sd-grid.stacked .sd-zone{min-height:200px}
.sd-column{display:grid;min-width:0;min-height:0;gap:${GRID_GAP}px;align-items:stretch}.sd-left{grid-template-rows:var(--sd-monitor-height) auto minmax(0,1fr)}.sd-right{grid-template-rows:var(--sd-terminal-height) auto minmax(0,1fr)}
.sd-zone{border:1px solid var(--sd-border);background:linear-gradient(180deg,#ffffff03,transparent),var(--sd-panel);border-radius:12px;display:flex;flex-direction:column;min-width:0;min-height:0;overflow:hidden;transition:border-color .2s,box-shadow .2s}
.sd-zone-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 12px;border-bottom:1px solid var(--sd-border);min-height:42px;flex:none;background:#ffffff02}
.sd-zone-title{display:flex;align-items:center;gap:8px;font-weight:620;font-size:12.5px;letter-spacing:.02em;min-width:0}.sd-zone-title svg{opacity:.8}
.sd-zone-actions{display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end}
.sd-iconbtn{width:27px;height:27px;display:grid;place-items:center;border:1px solid transparent;background:transparent;color:var(--sd-muted);border-radius:7px}.sd-iconbtn:hover:not(:disabled){color:var(--sd-text);background:#ffffff0c;border-color:var(--sd-border)}
.sd-body{padding:12px;overflow:auto;flex:1;min-height:0;min-width:0}
.sd-empty{height:100%;min-height:100px;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--sd-muted);text-align:center;font-size:12px;padding:18px}.sd-empty strong{color:#c9d7e5;font-size:13px;font-weight:600}.sd-empty svg{opacity:.48}
.sd-metrics{display:grid;grid-template-columns:repeat(3,minmax(88px,1fr));gap:8px;height:100%;align-content:start}.sd-metric{border:1px solid #ffffff0d;background:#ffffff04;border-radius:9px;padding:9px 10px;min-width:0}.sd-metric-label{font-size:10px;color:var(--sd-muted);margin-bottom:5px}.sd-metric-value{font-variant-numeric:tabular-nums;font-size:17px;font-weight:620;color:#d8e3ee}.sd-metric-value small{font-size:10px;color:var(--sd-muted);font-weight:400;margin-left:2px}
.sd-session-top{font-size:11px;color:var(--sd-muted);padding:8px 12px;border-bottom:1px dashed var(--sd-border);display:flex;align-items:center;justify-content:space-between;gap:8px}.sd-list{display:flex;flex-direction:column;gap:6px}.sd-session-row{border:1px solid var(--sd-border);background:#ffffff04;border-radius:8px;padding:8px 10px;text-align:left;color:var(--sd-text);width:100%;display:flex;align-items:center;gap:8px}.sd-session-row[aria-selected="true"]{border-color:var(--sd-accent);background:#24bfa81a;box-shadow:inset 3px 0 var(--sd-accent)}.sd-session-row:hover{border-color:#48657d}.sd-session-meta{margin-left:auto;font-size:10px;color:var(--sd-muted)}
.sd-terminal{background:#071019}.sd-terminal .sd-zone-head{background:#0a1621}.sd-screen{flex:1;min-height:0;overflow:auto;padding:14px 16px;font-family:var(--dsh-font-family-code,"Cascadia Code",Consolas,monospace);font-size:12px;line-height:1.7;color:#91aeb9;display:flex;flex-direction:column;gap:4px}.sd-screen-art{color:#2e7784;white-space:pre;font-size:11px;line-height:1.3}.sd-screen-hint{margin-top:auto;color:#b7ced8}.sd-screen-prompt{color:var(--sd-accent)}.sd-command-bar{display:flex;align-items:center;gap:8px;border-top:1px solid #1c3040;padding:9px 12px;background:#091520;flex:none}.sd-command-prompt{color:var(--sd-accent);font-family:monospace;font-size:13px}.sd-command-input{flex:1;min-width:0;border:1px solid #22394b;background:#0d1c2a;color:#d7e6ef;border-radius:6px;padding:7px 9px;font-size:12px}.sd-command-input:disabled{opacity:.62;cursor:not-allowed}.sd-tabs{display:flex;gap:3px;padding:6px 8px 0;border-bottom:1px solid var(--sd-border);overflow-x:auto;flex:none;background:#ffffff02}.sd-tab{appearance:none;border:1px solid transparent;border-bottom:none;background:transparent;color:var(--sd-muted);padding:7px 11px 8px;border-radius:7px 7px 0 0;font-size:12px;white-space:nowrap;position:relative;display:flex;align-items:center;gap:5px;top:1px}.sd-tab:hover{color:var(--sd-text);background:#ffffff08}.sd-tab[aria-selected="true"]{color:#b8fff2;background:#102b2c;border-color:#28575a;font-weight:620;box-shadow:inset 0 2px 0 var(--sd-accent)}.sd-root[data-grid="false"] .sd-zone{border-color:transparent;background:transparent}.sd-root[data-grid="false"] .sd-zone-head{border-bottom-color:#ffffff11}
.sd-split{flex:none;min-width:10px;min-height:10px;display:grid;place-items:center;position:relative;touch-action:none;user-select:none}.sd-split:before{content:"";position:absolute;border-radius:4px;background:#557086;opacity:.35;transition:background .15s,opacity .15s,transform .15s}.sd-split.vertical{cursor:col-resize}.sd-split.vertical:before{width:3px;height:44px;max-height:50%}.sd-split.horizontal{cursor:row-resize;min-height:10px}.sd-split.horizontal:before{height:3px;width:44px;max-width:50%}.sd-split:hover:before,.sd-split:focus-visible:before,.sd-split[data-dragging="true"]:before{background:var(--sd-accent);opacity:1;transform:scale(1.25)}.sd-split:focus-visible{outline-offset:-2px;background:#24bfa80d}.sd-split[data-dragging="true"]{background:#24bfa812}
.sd-vsplit{display:flex;flex-direction:column;gap:0;cursor:col-resize;touch-action:none;user-select:none;border-radius:8px;min-width:10px;position:relative}.sd-vsplit:before{content:"";position:absolute;left:4px;top:0;bottom:0;width:2px;background:#557086;opacity:.35;border-radius:2px;transition:opacity .15s,background .15s,box-shadow .15s}.sd-vsplit:hover:before,.sd-vsplit:focus-visible:before,.sd-vsplit[data-dragging="true"]:before{background:var(--sd-accent);opacity:1;box-shadow:0 0 0 3px #24bfa82e}.sd-vsplit[data-dragging="true"]{background:#24bfa80a}
.sd-layout-pop{border:1px solid var(--sd-border);background:var(--sd-panel2);border-radius:11px;padding:12px;display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));box-shadow:0 10px 30px #0005}.sd-layout-field{font-size:11px;color:var(--sd-muted);display:grid;gap:5px}.sd-layout-field input[type="range"]{accent-color:var(--sd-accent);width:100%}.sd-layout-field output{color:var(--sd-text);font-variant-numeric:tabular-nums}.sd-layout-actions{grid-column:1/-1;display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.sd-foot{display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap;font-size:10.5px;color:var(--sd-muted)}.sd-statusline{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.sd-overlay{position:fixed;inset:0;z-index:120;background:#030912b8;backdrop-filter:blur(3px);display:flex;align-items:center;justify-content:center;padding:24px;animation:sd-fade .14s ease-out}.sd-modal{width:min(880px,100%);height:min(640px,90vh);background:var(--sd-panel);border:1px solid #38516a;border-radius:16px;box-shadow:0 28px 80px #000a,0 0 0 1px #ffffff0a inset;display:flex;flex-direction:column;overflow:hidden}.sd-modal.small{width:min(460px,100%);height:auto}.sd-modal-head{padding:14px 18px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid var(--sd-border);flex:none;gap:10px}.sd-modal-title{font-size:15px;font-weight:660;display:flex;align-items:center;gap:8px}.sd-modal-main{display:grid;grid-template-columns:180px minmax(0,1fr);flex:1;min-height:0}.sd-nav{background:#09121d66;border-right:1px solid var(--sd-border);padding:12px 9px;display:flex;flex-direction:column;gap:3px;overflow:auto}.sd-nav button{border:1px solid transparent;background:transparent;color:var(--sd-muted);text-align:left;border-radius:8px;padding:8px 10px;font-size:12px;display:flex;align-items:center;justify-content:space-between;gap:8px}.sd-nav button:hover{color:var(--sd-text);background:#ffffff07}.sd-nav button[aria-selected="true"]{color:#c7fff5;background:#24bfa818;border-color:#2e6965;font-weight:600}.sd-settings-pane{padding:16px 20px;overflow:auto;min-width:0}.sd-pane-title{margin:0 0 4px;font-size:15px}.sd-pane-sub{color:var(--sd-muted);font-size:11px;margin-bottom:15px;line-height:1.6}.sd-setting{display:flex;align-items:flex-start;justify-content:space-between;gap:20px;padding:12px 0;border-bottom:1px solid #ffffff0c}.sd-setting-info{min-width:0}.sd-setting-label{font-size:12.5px;font-weight:560;margin-bottom:4px}.sd-setting-desc{font-size:10.5px;color:var(--sd-muted);line-height:1.6}.sd-setting-control{flex:none;display:flex;align-items:center;gap:7px}.sd-setting select{background:#0b1724;color:var(--sd-text);border:1px solid #38516a;border-radius:7px;padding:5px 8px;min-width:104px;font-size:12px}.sd-switch{appearance:none;width:36px;height:20px;border-radius:20px;border:1px solid #3f596e;background:#1a2a3a;position:relative;cursor:pointer;transition:background .18s;flex:none}.sd-switch:before{content:"";position:absolute;width:14px;height:14px;border-radius:50%;background:#9eb2c5;top:2px;left:2px;transition:transform .18s,background .18s}.sd-switch:checked{background:#168d83;border-color:#24bfa8}.sd-switch:checked:before{transform:translateX(16px);background:#effffb}.sd-apply-tag{font-size:9px;padding:2px 5px;border-radius:4px;border:1px solid #3b4e62;color:#a9bbce;white-space:nowrap}.sd-apply-tag.deferred{color:#f4cc8e;border-color:#665334;background:#f0b9650c}.sd-modal-foot{padding:11px 18px;border-top:1px solid var(--sd-border);display:flex;align-items:center;justify-content:space-between;gap:12px;flex:none;background:#09131e60}.sd-modal-message{font-size:11px;line-height:1.5;color:var(--sd-muted);min-width:0}.sd-modal-message.error{color:var(--sd-danger)}.sd-modal-message.ok{color:#8de2d2}.sd-modal-actions{display:flex;gap:8px;flex:none;flex-wrap:wrap}.sd-confirm-body{padding:18px;font-size:12.5px;line-height:1.75;color:#c4d2e0}.sd-confirm-count{font-size:26px;font-weight:700;color:var(--sd-accent);margin-right:5px}
.sd-toast{position:absolute;right:16px;bottom:14px;z-index:30;max-width:min(420px,calc(100% - 32px));padding:9px 12px;border-radius:9px;background:#172838;border:1px solid #3b6170;color:#d7f4f0;font-size:11.5px;box-shadow:0 8px 24px #0006;pointer-events:none}.sd-toast.error{border-color:#7e3b47;color:#ffc2c8;background:#2b1820}
@keyframes sd-fade{from{opacity:0}to{opacity:1}}
@media(max-width:640px){.sd-shell{padding:10px}.sd-modal-main{grid-template-columns:1fr}.sd-nav{flex-direction:row;overflow-x:auto;border-right:none;border-bottom:1px solid var(--sd-border);padding:8px}.sd-nav button{white-space:nowrap}.sd-metrics{grid-template-columns:repeat(3,minmax(0,1fr))}.sd-metrics .sd-metric{padding:7px}.sd-modal{height:94vh}.sd-overlay{padding:10px}.sd-setting{gap:10px}.sd-pane-title{font-size:14px}}
@media(prefers-reduced-motion:reduce){.sd-overlay{animation:none}}
`;
      // A shared viewBox keeps the ink centered regardless of the host font or locale.
      const actionPaths = {
        add: "M4 10h12M10 4v12", close: "M5 5l10 10M15 5L5 15",
        collapse: "M5 12.5l5-5 5 5", expand: "M5 7.5l5 5 5-5", hide: "M5 5l5 5-5 5M10 5l5 5-5 5",
        maximize: "M11 3h6v6M17 3l-5 5M9 17H3v-6M3 17l5-5",
        restore: "M17 8h-5V3M12 8l5-5M3 12h5v5M8 12l-5 5",
        splitRight: "M3 3h14v14H3zM10 3v14", splitDown: "M3 3h14v14H3zM3 10h14",
        equalize: "M3 3h14v14H3zM10 3v14M3 10h14",
        compare: "M3 7h14l-4-4M17 13H3l4 4",
      };
      const actionIcon = name => h("svg", { className:"sd-action-icon", width:16, height:16, viewBox:"0 0 20 20", fill:"none", "aria-hidden":true },
        h("path", { d:actionPaths[name], stroke:"currentColor", strokeWidth:1.7, strokeLinecap:"round", strokeLinejoin:"round" }));
      const IconGear = () => h("svg", { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true }, h("path", { d: "M12 15.2a3.2 3.2 0 1 0 0-6.4 3.2 3.2 0 0 0 0 6.4Z", stroke: "currentColor", strokeWidth: 1.7 }), h("path", { d: "M19.4 15a1.7 1.7 0 0 0 .34 1.88l.06.06-2.55 2.55-.06-.06a1.7 1.7 0 0 0-1.88-.34 1.7 1.7 0 0 0-1.03 1.56V21h-3.6v-.09A1.7 1.7 0 0 0 9.65 19.35a1.7 1.7 0 0 0-1.88.34l-.06.06-2.55-2.55.06-.06A1.7 1.7 0 0 0 5.56 15a1.7 1.7 0 0 0-1.56-1.03H3.9v-3.6h.1A1.7 1.7 0 0 0 5.56 9.34a1.7 1.7 0 0 0-.34-1.88L5.16 7.4l2.55-2.55.06.06a1.7 1.7 0 0 0 1.88.34H9.7A1.7 1.7 0 0 0 10.75 3.7V3.6h3.6v.1a1.7 1.7 0 0 0 1.03 1.56 1.7 1.7 0 0 0 1.88-.34l.06-.06 2.55 2.55-.06.06a1.7 1.7 0 0 0-.34 1.88v.05a1.7 1.7 0 0 0 1.56 1.03h.09v3.6h-.09A1.7 1.7 0 0 0 19.4 15Z", stroke: "currentColor", strokeWidth: 1.35, strokeLinejoin: "round" }));

      function Zone({ title, subtitle, toolbar, icon, actions, className = "", bodyClass = "", children, ariaLabel, block, draggable, collapsed, dragBlock, dropActive, canDrop, onDragStart, onDragEnd, onDragOverBlock, onDragLeaveBlock, onDropBlock, onContextMenu }) {
        const sourceOf = event => { try { const raw = event.dataTransfer?.getData("text/plain") || ""; return raw.startsWith("sd-block:") ? raw.slice(9) : null; } catch { return null; } };
        const sectionProps = { className: "sd-zone " + className + (collapsed ? " sd-collapsed" : "") + (dropActive ? " sd-drop-target" : ""), "aria-label": ariaLabel || title, "data-block": block };
        if (onDragOverBlock) { sectionProps.onDragOver = event => { const src = dragBlock || sourceOf(event); if (!src || !canDrop?.(src, block)) return; event.preventDefault(); try { event.dataTransfer.dropEffect = "move"; } catch {} onDragOverBlock(src, block, event); }; sectionProps.onDragLeave = event => { if (event.currentTarget.contains(event.relatedTarget)) return; onDragLeaveBlock?.(block, event); }; sectionProps.onDrop = event => { const src = dragBlock || sourceOf(event); if (!src || !canDrop?.(src, block)) return; event.preventDefault(); event.stopPropagation(); onDropBlock?.(src, block, event); }; }
        const headProps = { className: "sd-zone-head", draggable: draggable === true, "data-block": block };
        if (onContextMenu) headProps.onContextMenu = event => { event.preventDefault(); event.stopPropagation(); onContextMenu(event); };
        if (draggable) { headProps.onDragStart = event => { event.stopPropagation(); try { event.dataTransfer.effectAllowed = "move"; event.dataTransfer.setData("text/plain", "sd-block:" + block); } catch {} onDragStart?.(block, event); }; headProps.onDragEnd = event => onDragEnd?.(block, event); }
        return h("section", sectionProps,
          h("header", headProps, toolbar || h(React.Fragment, null,
            h("div", { className:block === "sessions" ? "sd-zone-title sd-session-top" : "sd-zone-title" }, icon || null, h("span", { title, "aria-live":block === "sessions" ? "polite" : undefined }, title),
              subtitle && h("bdi", { className:"sd-subtitle", dir:"ltr", title:subtitle }, subtitle)),
            h("div", { className:"sd-zone-actions" }, actions))),
          h("div", { className:"sd-body " + bodyClass }, children));
      }
      function Empty({ title, text, children }) { return h("div", { className: "sd-empty" }, h(Icon, { size: 30 }), h("strong", null, title), h("span", null, text), children || null); }
      function Separator({ orientation, label, value, min, max, onPointerDown, onKeyDown, onReset, dragging, testId }) {
        const onDown = event => { if (event.button !== undefined && event.button !== 0) return; event.preventDefault(); event.currentTarget.focus(); onPointerDown(event); };
        return h("div", { className: "sd-split " + orientation, role: "separator", tabIndex: 0, "aria-label": label, "aria-orientation": orientation === "vertical" ? "vertical" : "horizontal", "aria-valuemin": min, "aria-valuemax": max, "aria-valuenow": value, "aria-valuetext": value + t(" DIP；方向键调整，Home 最小，End 最大，双击恢复默认"), "data-dragging": dragging ? "true" : "false", "data-testid": testId, onPointerDown: onDown, onKeyDown: event => { if (event.key === "Enter") { event.preventDefault(); onReset() } else onKeyDown(event); }, onDoubleClick: event => { event.preventDefault(); onReset() } });
      }
      function StatusDot({ active, label }) { return h("span", { className: "sd-dot " + (active ? "ok" : "warn"), role: "img", "aria-label": label, title: label }); }

      function settingChoice(value) {
        const labels = { system: t("跟随系统"), light: t("浅色"), dark: t("深色"), en: "English", "zh-CN": t("简体中文"),
          path: t("完整路径"), breadcrumb: t("面包屑"), block: t("方块"), bar: t("竖线"), underline: t("下划线") };
        return labels[value] || String(value);
      }

      function SettingsDialog({ open, snapshot, onClose, onSave, initialGroup, returnFocusRef }) {
        const [group, setGroup] = useState("general");
        // Overlay only edited fields: a preference broadcast must not replace a draft,
        // or silently roll back untouched settings when this dialog saves later.
        const [edits, setEdits] = useState({});
        const draft = { ...snapshot.values, ...edits };

        const [saving, setSaving] = useState(false);
        const [message, setMessage] = useState({ kind: "", text: "" });
        const dialogRef = useRef(null);
        const [programPicker, setProgramPicker] = useState({ open: false, initialPath: "" });
        useEffect(() => { if (!open) return; setProgramPicker({ open: false, initialPath: "" }); const returnTarget = returnFocusRef.current || (document.activeElement && document.activeElement.tagName !== "BODY" ? document.activeElement : null); setEdits({}); setSaving(false); setMessage({ kind: "", text: "" }); setGroup(initialGroup || "general"); const first = dialogRef.current?.querySelector("button,select,input"); first?.focus?.(); return () => { try { if (returnTarget && returnTarget.isConnected && !returnTarget.closest("[role=dialog]")) returnTarget.focus?.(); } catch {} }; }, [open]);
        useEffect(() => { if (!open || !saving) return; const active = document.activeElement; if (!active || active === document.body || active.disabled || !dialogRef.current?.contains(active)) dialogRef.current?.focus?.(); }, [open, saving]);
        useEffect(() => { if (!open) return; const node = dialogRef.current; const onKey = event => {
            if (programPicker.open) {
              if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); setProgramPicker({ open: false, initialPath: "" }); setTimeout(() => { try { document.getElementById("sd-editor-program-browse")?.focus?.(); } catch {} }, 0); }
              return;
            }
            if (event.key === "Escape") { event.preventDefault(); if (!saving) onClose(); return; }
            if (event.key !== "Tab") return; const root = dialogRef.current; if (!root) return; const items = Array.from(root.querySelectorAll("button:not(:disabled),select:not(:disabled),input:not(:disabled),[tabindex='0']:not(:disabled)")).filter(el => el.offsetParent !== null); if (!items.length) return; const first = items[0], last = items[items.length - 1]; if (event.shiftKey && (document.activeElement === first || !root.contains(document.activeElement))) { event.preventDefault(); last.focus(); } else if (!event.shiftKey && (document.activeElement === last || !root.contains(document.activeElement))) { event.preventDefault(); first.focus(); }
          }; document.addEventListener("keydown", onKey, true); return () => { document.removeEventListener("keydown", onKey, true); }; }, [open, saving, programPicker.open]);
        if (!open) return null;
        const groupItems = SETTINGS_META.filter(item => item.group === group);
        const changedKeys = SETTINGS_META.filter(item => draft[item.key] !== snapshot.values[item.key]);
        const dirty = changedKeys.length > 0;
        const editValues = changes => setEdits(old => {
          const next = { ...old };
          for (const [key, value] of Object.entries(changes)) {
            if (value === snapshot.values[key]) delete next[key]; else next[key] = value;
          }
          return next;
        });
        const update = (item, raw) => { const value = item.type === "boolean" ? raw : item.type === "enum-number" ? Number(raw) : item.type === "integer" ? (raw === "" ? "" : Number(raw)) : raw; editValues({ [item.key]: value }); setMessage({ kind: "", text: "" }); };
        const programMeta = SETTINGS_META.find(item => item.key === "editor.program");
        const focusProgramBrowse = () => setTimeout(() => { try { document.getElementById("sd-editor-program-browse")?.focus?.(); } catch {} }, 0);
        const closeProgramPicker = () => { setProgramPicker({ open: false, initialPath: "" }); focusProgramBrowse(); };
        const openProgramPicker = () => { if (saving) return; const current = typeof draft["editor.program"] === "string" ? draft["editor.program"].trim().replace(/^"(.+)"$/, "$1") : ""; const absoluteLooking = /^(?:[A-Za-z]:(?:[\\/]|$)|[\\/]|~)/.test(current); setProgramPicker({ open: true, initialPath: absoluteLooking ? current : "" }); };
        const chooseProgram = programPath => { update(programMeta, programPath); setProgramPicker({ open: false, initialPath: "" }); setMessage({ kind: "", get text() { return t("已选宿主程序并填入草稿：") + programPath + t("。点“应用并保存”后，对下一次打开生效。"); } }); focusProgramBrowse(); };
        const restoreDefaultProgram = () => { update(programMeta, ""); setMessage({ kind: "", get text() { return t("已恢复默认程序（草稿）：留空时 Windows 使用记事本（notepad.exe），macOS/Linux 使用系统默认程序；参数模板保持不变。点“应用并保存”后生效。"); } }); };
        const save = async () => { if (!dirty || saving) return; const patch = {}; for (const item of changedKeys) { const value = draft[item.key]; if (item.type === "integer" && (!Number.isInteger(value) || value < item.min || value > item.max)) { setMessage({ kind: "error", get text() { return t("未保存：") + t(item.label) + t(" 必须是 ") + item.min + "–" + item.max + t(" 之间的整数。"); } }); return; } if (item.type === "string" && (value.length > 1024 || value.includes("\0"))) { setMessage({ kind: "error", get text() { return t("未保存：") + t(item.label) + t(" 最多 1024 个字符，且不能包含空字符。"); } }); return; } patch[item.key] = value; } setSaving(true); setMessage({ kind: "", get text() { return t("正在提交到本地 SQLite…"); } }); try { await onSave(patch); setEdits({}); setMessage({ kind: "ok", text: "" }); } catch (error) { setMessage({ kind: "error", get text() { return t("未保存：") + errorText(error) + t("。旧设置保持生效，可重试或取消。"); } }); } finally { setSaving(false); } };
        const resetGroup = () => { editValues(Object.fromEntries(groupItems.map(item => [item.key, item.defaultValue]))); setMessage({ kind: "", get text() { return t("已填入本组默认值（尚未保存）"); } }); };
        const applyLabel = item => item.apply === "immediate" ? t("立即生效") : item.apply === "next-connection" ? t("重连或新连接生效") : item.apply === "next-open" ? t("下次打开文件生效") : t("下一个新终端生效");
        return h("div", { className: "sd-overlay", role: "presentation", onMouseDown: event => { if (event.target === event.currentTarget && !saving) onClose(); } },
          h("div", { className: "sd-modal", role: "dialog", "aria-modal": "true", "aria-labelledby": "sd-settings-title", ref: dialogRef, tabIndex: -1, onMouseDown: event => event.stopPropagation() },
            h("header", { className: "sd-modal-head" }, h("div", { className: "sd-modal-title", id: "sd-settings-title" }, h(IconGear), t("选项中心")), h("button", { className: "sd-iconbtn", "aria-label": t("关闭选项中心"), onClick: onClose, disabled: saving }, actionIcon('close'))),
            h("div", { className: "sd-modal-main" },
              h("nav", { className: "sd-nav", role: "tablist", "aria-label": t("设置分组"), "aria-orientation": "vertical" }, Object.keys(GROUP_TITLES).map(id => h("button", { key: id, role: "tab", "aria-selected": group === id, "aria-controls": "sd-settings-pane", id: "sd-tab-" + id, tabIndex: group === id ? 0 : -1, onClick: () => setGroup(id), onKeyDown: event => { const ids = Object.keys(GROUP_TITLES); const i = ids.indexOf(group); if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") { event.preventDefault(); const n = event.key === "Home" ? 0 : event.key === "End" ? ids.length - 1 : (i + (event.key === "ArrowDown" ? 1 : -1) + ids.length) % ids.length; setGroup(ids[n]); dialogRef.current?.querySelector("#sd-tab-" + ids[n])?.focus(); } } }, h("span", null, t(GROUP_TITLES[id])), h("span", { style: { fontSize: "9.5px", opacity: .65 } }, String(SETTINGS_META.filter(item => item.group === id).length))))),
              h("div", { className: "sd-settings-pane", id: "sd-settings-pane", role: "tabpanel", "aria-labelledby": "sd-tab-" + group, tabIndex: 0 },
                h("h3", { className: "sd-pane-title" }, t(GROUP_TITLES[group])), h("div", { className: "sd-pane-sub" }, t("修改后点“应用并保存”才会生效。")),
                groupItems.map(item => { const id = "sd-control-" + item.key; const val = draft[item.key]; let control; if (item.type === "boolean") control = h("input", { id, className: "sd-switch", type: "checkbox", role: "switch", checked: Boolean(val), "aria-label": t(item.label), onChange: event => update(item, event.target.checked) }); else if (item.type === "integer") { const invalid = !Number.isInteger(val) || val < item.min || val > item.max; control = h("div", { className: "sd-integer-control" }, h("input", { id, type: "number", inputMode: "numeric", min: item.min, max: item.max, step: 1, value: val === "" ? "" : String(val), "aria-label": t(item.label), "aria-invalid": invalid ? "true" : undefined, "aria-describedby": id + "-hint", onChange: event => update(item, event.target.value) }), h("span", { id: id + "-hint", className: "sd-range-hint", "aria-live": "polite" }, invalid ? item.min + "–" + item.max + t(" 的整数") : item.key === "terminal.keepaliveSeconds" ? t("0 关闭 · 默认 30 · 最大 3600") : t("默认 ") + item.defaultValue + " · " + item.min + "–" + item.max)); } else if (item.type === "string") {
                  const textInput = h("input", { id, className: "sd-input sd-string-setting", type: "text", maxLength: 1024, value: val, "aria-label": t(item.label), "aria-describedby": id + "-hint", autoComplete: "off", spellCheck: false, onChange: event => update(item, event.target.value) });
                  if (item.key === "editor.program") {
                    const programValue = typeof val === "string" ? val.trim() : "";
                    control = h("div", { className: "sd-editor-program-control" },
                      h("div", { className: "sd-program-row" }, textInput,
                        h("button", { id: "sd-editor-program-browse", type: "button", className: "sd-btn ghost", disabled: saving, onClick: openProgramPicker, title: t("浏览运行 ShellDock 的宿主电脑上的可执行程序；不使用浏览器文件选择") }, t("浏览…")),
                        h("button", { id: "sd-editor-program-default", type: "button", className: "sd-btn ghost", disabled: saving || val === "", onClick: restoreDefaultProgram, title: t("清空程序路径（草稿）；参数模板保持不变") }, t("恢复默认"))),
                      h("div", { className: "sd-program-status", "data-program-mode": programValue ? "custom" : "default" }, t("当前草稿：") + (programValue || t("默认程序（Windows 为记事本 notepad.exe）")) + t("。在宿主电脑上打开，不是浏览器所在设备。")));
                  } else control = textInput;
                } else control = h("select", { id, value: val, "aria-label": t(item.label), onChange: event => update(item, event.target.value) }, item.choices.map(choice => h("option", { key: String(choice), value: String(choice) }, item.type === "enum-number" ? (choice === 0 ? t("关闭（0）") : String(choice)) : settingChoice(choice))));
                  return h("div", { className: "sd-setting" + (item.key === "editor.program" ? " sd-setting-wide sd-setting-text" : item.type === "string" ? " sd-setting-text" : ""), key: item.key }, h("div", { className: "sd-setting-info" },
                    h("div", { className: "sd-setting-heading" }, h("label", { className: "sd-setting-label", htmlFor: id }, t(item.label)), h("span", { className: "sd-apply-tag " + (item.apply === "immediate" ? "" : "deferred") }, applyLabel(item))),
                    h("div", { className: "sd-setting-desc", id: item.type === "string" ? id + "-hint" : undefined }, h("code", { style: { fontSize: "9.5px", opacity: .7 } }, item.key), item.key === "general.language" ? t("。跟随系统使用浏览器报告的语言，非中文环境显示 English。切换时保留输入内容。") :
                      item.key === "general.appearance" ? t("。跟随系统时实时切换；原生标题栏和菜单由宿主管理，可能保持原外观。") :
                      item.key === "terminal.followAppearance" ? t("。仅切换终端显示配色，不重建会话或改写原有颜色。关闭后恢复原配色。") :
                      item.key === "layout.autoSelectNewTab" ? t("。关闭后，新会话不抢占已有活动会话的标签、分屏或键盘焦点；尚无活动会话时仍选中。") : item.key === "layout.confirmCloseWindow" ? t("。已有连接/连接中会话时，退出前询问数量并可取消。") : item.key === "layout.confirmCloseSession" ? t("。只关闭目标 SSH 会话及其传输，不影响其它标签。") : item.key === "terminal.keepaliveSeconds" ? t("。每跳独立发送 OpenSSH keepalive；0 关闭，连续三次最多等 15 秒无响应即断开。下一连接或重连生效。") : item.key === "transfer.downloadDirectory" ? t("。填本机绝对路径或 ~，留空用 Downloads。开始下载时才创建目录。") : item.key === "editor.program" ? t("。只影响运行 ShellDock 的宿主电脑。“浏览…”选择该机上的程序，不经过 shell。留空使用默认程序（Windows 记事本 / macOS open / Linux xdg-open）。不影响已打开的会话。启动成功只表示已交付副本并开始监看，不保证保存一定回传成功。") : item.key === "editor.arguments" ? t("。按空白分隔参数，{file} 代表副本的绝对路径。省略时自动追加路径，不经 shell 展开。") : item.key === "editor.debounceMs" ? t("。保存后等待这段时间再回传，期间多次保存只传最后一版。持续写入时最多等 2 秒或所设时长，取较长者。已打开的副本保持原设置。") : item.apply === "immediate" ? t("。保存提交后立即跨窗口生效。") : t("。不重建现有终端；保留给下一次连接/新终端使用。") )),
                    h("div", { className: "sd-setting-control" }, control));
                }),
                h("div", { style: { marginTop: "12px" } }, h("button", { className: "sd-btn ghost", onClick: resetGroup, disabled: saving }, t("本组恢复默认（草稿）"))))),
            h("footer", { className: "sd-modal-foot" }, h("div", { className: "sd-modal-message " + message.kind, role: message.kind === "error" ? "alert" : "status", "aria-live": "polite" }, (message.kind === "ok" ? t("已保存并提交。即时项立即生效；延迟项仅应用到后续重连、新连接或新终端，不重建当前终端。外部编辑设置对新建会话生效，复用中的副本保持原设置。") : message.text) || (dirty ? t("有 {0} 项未保存，仍使用原设置。", changedKeys.length) : t("所有修改均已提交"))), h("div", { className: "sd-modal-actions" }, h("button", { className: "sd-btn ghost", onClick: () => { if (!dirty) { onClose(); return; } if (window.confirm(t('放弃未保存的设置修改？'))) onClose(); }, disabled: saving }, t("取消")), h("button", { className: "sd-btn primary", onClick: save, disabled: !dirty || saving }, saving ? t("提交中…") : t("应用并保存"))))), programPicker.open ? h(window.__ShellDockExt.EditorProgramPicker, { h, R: React, api, initialPath: programPicker.initialPath, onCancel: closeProgramPicker, onSelect: chooseProgram }) : null);
      }

      function ConfirmDialog({ request, onCancel, onConfirm }) {
        const ref = useRef(null);
        useEffect(() => { if (!request) return; const prior = document.activeElement; ref.current?.querySelector("button")?.focus?.(); return () => { try { prior?.focus?.(); } catch {} }; }, [request]);
        if (!request) return null;
        return h("div", { className: "sd-overlay", role: "presentation" }, h("div", { className: "sd-modal small", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "sd-confirm-title", "aria-describedby": "sd-confirm-desc", ref, onKeyDown: event => { if (event.key === "Escape") { event.preventDefault(); onCancel(); } } },
          h("header", { className: "sd-modal-head" }, h("div", { className: "sd-modal-title", id: "sd-confirm-title" }, request.title || t("确认操作？"))),
          h("div", { className: "sd-confirm-body", id: "sd-confirm-desc" }, request.count ? h("div", null, h("span", { className: "sd-confirm-count" }, request.count), t("个活动或本地运行实例将结束")) : null, h("p", { style: { margin: "8px 0 0" } }, request.message || t("确认后才会执行关闭；取消不会影响任何会话。"))),
          h("footer", { className: "sd-modal-foot" }, h("span", { style: { fontSize: "11px", color: "var(--sd-muted)" } }, t("默认聚焦取消")), h("div", { className: "sd-modal-actions" }, h("button", { className: "sd-btn ghost", onClick: onCancel }, t("取消")), h("button", { className: "sd-btn danger", onClick: onConfirm }, request.confirmLabel || t("确认"))))));
      }

      function CapabilityNotice({ notice, onClose }) {
        const ref = useRef(null);
        useEffect(() => { if (!notice) return; const prior = document.activeElement; ref.current?.focus?.(); return () => { try { prior?.focus?.(); } catch {} }; }, [notice]);
        if (!notice) return null;
        return h("div", { className: "sd-overlay", role: "presentation" }, h("div", { className: "sd-modal small", role: "alertdialog", "aria-modal": "true", "aria-labelledby": "sd-capability-title", "aria-describedby": "sd-capability-desc", ref, tabIndex: -1, onKeyDown: event => { if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); } else if (event.key === "Tab") { event.preventDefault(); ref.current?.querySelector("button")?.focus(); } } },
          h("header", { className: "sd-modal-head" }, h("div", { className: "sd-modal-title", id: "sd-capability-title" }, notice.title)),
          h("div", { className: "sd-confirm-body", id: "sd-capability-desc" }, h("p", { style: { margin: "8px 0 0" } }, notice.message)),
          h("footer", { className: "sd-modal-foot" }, h("span", { style: { fontSize: "11px", color: "var(--sd-muted)" } }, t("能力说明 · 未读取、导入或保存数据")), h("div", { className: "sd-modal-actions" }, h("button", { className: "sd-btn primary", onClick: onClose }, t("知道了"))))));
      }

      function ImportDialog({ onClose, onImported }) {
        const [phase, setPhase] = useState('pick'); const [request, setRequest] = useState(null); const [preview, setPreview] = useState(null); const [selected, setSelected] = useState(() => new Set());
        const [fileName, setFileName] = useState(''); const [fileSize, setFileSize] = useState(0); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const [errorCode, setErrorCode] = useState(''); const [result, setResult] = useState(null);
        const ref = useRef(null); const alive = useRef(true); const MAX = 2 * 1024 * 1024; const labels = { ready:t('可导入'), existing:t('已存在'), duplicate:t('文件内重复'), invalid:t('不可导入') };
        useEffect(() => { alive.current = true; const prior = document.activeElement; return () => { alive.current = false; try { prior?.focus?.(); } catch {} }; }, []);
        useEffect(() => { const timer = setTimeout(() => { const target = ref.current?.querySelector('[data-autofocus]') || ref.current?.querySelector('input:not(:disabled), button.primary'); target?.focus?.(); }, 0); return () => clearTimeout(timer); }, [phase]);
        async function showPreview(nextRequest) {
          setBusy(true); setError(''); setErrorCode('');
          try { const data = await api('/imports/preview', { method:'POST', body:nextRequest }); if (!alive.current) return; setRequest(nextRequest); setPreview(data); setSelected(new Set(data.rows.filter(row => row.status === 'ready').map(row => row.index))); setPhase('preview'); }
          catch (failure) { if (alive.current) { setError(failure.message ? failure : '无法读取该文件'); setErrorCode(failure.code || '') } }
          finally { if (alive.current) setBusy(false) }
        }
        async function chooseFile(event) {
          const file = event.target.files?.[0]; event.target.value = ''; if (!file) return;
          if (!/\.(csv|tsv|txt|json)$/i.test(file.name || '')) { setError('仅支持 CSV、TSV、TXT 或 JSON 文件；其他格式未读取。'); setErrorCode(''); return }
          if (file.size > MAX) { setError('文件超过 2 MiB 上限；未读取，也未导入。'); setErrorCode(''); return }
          let text; try { text = await file.text() } catch { setError('浏览器无法读取此文件；未导入。'); return }
          setFileName(file.name); setFileSize(file.size); await showPreview({ filename:file.name, text });
        }
        function toggle(index) { if (busy) return; setSelected(current => { const next = new Set(current); if (next.has(index)) next.delete(index); else next.add(index); return next }) }
        const readyRows = preview ? preview.rows.filter(row => row.status === 'ready') : []; const allSelected = readyRows.length > 0 && readyRows.every(row => selected.has(row.index));
        async function commit() {
          if (!request || !preview || !selected.size || busy) return; setBusy(true); setError(''); setErrorCode('');
          try { const data = await api('/imports/commit', { method:'POST', body:{ ...request, selected:[...selected].sort((a, b) => a - b) } }); if (!alive.current) return; setResult(data.result); setPhase('done'); onImported?.(data.result); }
          catch (failure) { if (alive.current) { setError(failure.message ? failure : '导入失败，未写入任何新连接'); setErrorCode(failure.code || '') } }
          finally { if (alive.current) setBusy(false) }
        }
        function keyDown(event) { if (event.key === 'Escape' && !busy) { event.preventDefault(); event.stopPropagation(); onClose() } else if (event.key === 'Tab') { const nodes = [...(ref.current?.querySelectorAll('button:not(:disabled), input:not(:disabled)') || [])]; if (!nodes.length) return; const first = nodes[0], last = nodes[nodes.length - 1]; if (event.shiftKey && (document.activeElement === first || !ref.current?.contains(document.activeElement))) { event.preventDefault(); last.focus() } else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first.focus() } } }
        const rowReason = row => hostMessage(row.error) || (row.authType === 'privateKey' ? t('私钥文件：') + (row.privateKeyPath || t('未指定')) : t('密码认证')) + (row.newFolderNames?.length ? t(' · 将新建文件夹：') + row.newFolderNames.join(' / ') : '');
        const previewTable = preview ? h('div', { className:'sd-import-tablewrap' },
          h('table', { className:'sd-import-table', 'aria-label':t('导入预览列表') },
            h('thead', null, h('tr', { key:'head' },
              h('th', { key:'all', scope:'col' }, h('input', { type:'checkbox', 'aria-label':t('选择全部可导入连接'), checked:allSelected, disabled:!readyRows.length || busy, onChange:() => setSelected(allSelected ? new Set() : new Set(readyRows.map(row => row.index))) })),
              h('th', { key:'line', scope:'col' }, t('行')), h('th', { key:'status', scope:'col' }, t('状态')), h('th', { key:'name', scope:'col' }, t('名称')), h('th', { key:'address', scope:'col' }, t('地址:端口')), h('th', { key:'username', scope:'col' }, t('用户名')), h('th', { key:'folder', scope:'col' }, t('文件夹 / 说明'))
            )),
            h('tbody', null, preview.rows.map(row => h('tr', { key:row.index, 'data-status':row.status },
              h('td', { key:'choose' }, row.status === 'ready' ? h('input', { type:'checkbox', 'aria-label':t('选择第 ') + row.line + t(' 行 ') + (row.name || ''), checked:selected.has(row.index), disabled:busy, onChange:() => toggle(row.index) }) : h('span', { 'aria-hidden':true, style:{opacity:.4} }, '—')),
              h('td', { key:'line' }, row.line ?? row.index + 1),
              h('td', { key:'status' }, h('span', { className:'sd-import-status ' + row.status }, labels[row.status] || row.status)),
              h('td', { key:'name' }, row.name || '—'),
              h('td', { key:'address', style:{fontFamily:'ui-monospace,Consolas,monospace',overflowWrap:'anywhere'} }, row.address ? row.address + ':' + row.port : '—'),
              h('td', { key:'username' }, row.username || '—'),
              h('td', { key:'folder' }, row.folderPath ? h('div', { key:'path' }, row.folderPath) : null, h('div', { key:'why', className:row.error ? 'sd-import-reason invalid' : 'sd-import-reason' }, row.status === 'ready' ? rowReason(row) : hostMessage(row.error) || rowReason(row)))
            )))
          )
        ) : null;
        return h('div', { className:'sd-overlay2', onMouseDown:event => { if (event.target === event.currentTarget && !busy) onClose() } }, h('div', { className:'sd-dialog sd-import-dialog', role:'dialog', 'aria-modal':'true', 'aria-labelledby':'sd-import-title', 'aria-describedby':'sd-import-desc', tabIndex:-1, ref, onKeyDown:keyDown },
          h('header', { className:'sd-dialog-head' }, h('div', null, h('span', { id:'sd-import-title' }, t('导入连接')), h('div', { id:'sd-import-desc', style:{fontSize:'11px',fontWeight:400,color:'var(--sd-muted)',marginTop:'2px'} }, t('先预览、再选择；只添加新条目，不覆盖已有连接'))), h('button', { type:'button', className:'sd-iconbtn', onClick:() => { if (!busy) onClose() }, disabled:busy, 'aria-label':t('关闭导入连接') }, actionIcon('close'))),
          h('div', { className:'sd-dialog-body' },
            phase === 'pick' ? h('div', { className:'sd-import-pick' },
              h('p', { style:{margin:'0 0 12px'} }, t('选择从旧客户端或其他工具导出的连接清单。文件只在本机浏览器读取，并发送到本机 ShellDock 接口解析；不会访问文件中的地址。')),
              h('label', { className:'sd-import-file' }, h('span', { style:{fontWeight:600} }, t('连接数据文件')), h('input', { type:'file', accept:'.csv,.tsv,.txt,.json,text/csv,text/plain,application/json', onChange:chooseFile, disabled:busy, 'data-autofocus':true })),
              h('div', { className:'sd-import-notes' }, h('p', null, t('支持带表头的 UTF-8 CSV / TSV / TXT，或连接对象数组 / { hosts: [...] } JSON；单个文件最多 2 MiB、2000 条。')), h('p', null, t('必需列：名称、地址、用户名；可选：端口（默认 22）、备注、文件夹、认证方式、私钥文件路径。认识的列名含中英文别名，例如 name/host/port。')), h('p', { style:{fontWeight:600} }, t('安全边界：密码、口令、私钥内容及私钥口令列全部丢弃，不预览、不发送到凭据服务、不写入 SQLite；未知列也忽略。导入不是加密备份，不包含密码、跳板、代理或隧道策略。')), h('p', null, t('现有文件夹按路径、不区分大小写复用；缺失文件夹自动创建。同级同名已有连接保留原样。确认导入时重新检查冲突，变化则拒绝而不部分写入。'))),
              error ? h('div', { className:'sd-banner error', role:'alert' }, errorText(error)) : null
            ) : phase === 'preview' && preview ? h('div', null,
              h('div', { className:'sd-import-summary', role:'status' }, h('strong', null, fileName), h('span', null, (fileSize / 1024).toFixed(1) + ' KiB · ' + String(preview.format || '').toUpperCase()), h('span', null, t('共 ') + preview.counts.total + t(' 条 · 可导入 ') + preview.counts.ready + t(' · 已存在 ') + preview.counts.existing + t(' · 文件内重复 ') + preview.counts.duplicate + t(' · 不可导入 ') + preview.counts.invalid), h('span', null, t('将新建文件夹 ') + preview.counts.newFolders + t(' 个（仅确认后）'))),
              preview.warnings?.length ? h('ul', { className:'sd-import-warnings' }, preview.warnings.map((text, i) => h('li', { key:i }, hostMessage(text)))) : null,
              error ? h('div', { className:'sd-banner error', role:'alert', style:{marginBottom:'8px'} }, errorText(error), errorCode === 'IMPORT_SELECTION_STALE' ? h('div', { style:{marginTop:'8px'} }, h('button', { type:'button', className:'sd-btn ghost', disabled:busy, onClick:() => showPreview(request) }, t('重新预览此文件'))) : null) : null,
              previewTable
            ) : phase === 'done' && result ? h('div', { className:'sd-import-done', role:'status' }, h('h3', { style:{marginTop:0} }, t('已导入 ') + result.importedCount + t(' 条连接')), h('p', null, t('新建文件夹 ') + result.createdFolders.length + t(' 个。密码与私钥未导入；仍需在“编辑连接 → 认证”单独配置凭据。')), h('p', null, t('未导入 ') + result.counts.skipped + t(' 条（已有、文件内重复或无效）。连接与文件夹已写入本地 SQLite，其他窗口会自动刷新。')), h('p', { style:{color:'var(--sd-muted)',fontSize:'11px'} }, result.createdFolders.length ? t('新建：') + result.createdFolders.map(folder => folder.name).join(t('、')) : t('未新建文件夹。'))) : null
          ),
          h('footer', { className:'sd-dialog-foot' }, h('span', { style:{marginRight:'auto',fontSize:'11px',color:'var(--sd-muted)'} }, phase === 'preview' ? t('已选择 {0} 条；不导入未勾选行', selected.size) : phase === 'done' ? t('导入完成 · 没有覆盖现有记录') : t('支持 CSV / TSV / TXT / JSON')),
            phase === 'pick' ? h('button', { type:'button', className:'sd-btn ghost', onClick:onClose, disabled:busy }, busy ? t('读取并分析中…') : t('取消')) : null,
            phase === 'preview' ? h('button', { type:'button', className:'sd-btn ghost', disabled:busy, onClick:() => { setPhase('pick'); setPreview(null); setError(''); setErrorCode(''); setSelected(new Set()) } }, t('换一个文件')) : null,
            phase === 'preview' ? h('button', { type:'button', className:'sd-btn ghost', onClick:onClose, disabled:busy }, t('取消')) : null,
            phase === 'preview' ? h('button', { type:'button', className:'sd-btn primary', disabled:busy || !selected.size, onClick:commit }, busy ? t('正在写入…') : t('导入 ') + selected.size + t(' 条连接')) : null,
            phase === 'done' ? h('button', { type:'button', className:'sd-btn primary', onClick:onClose, 'data-autofocus':true }, t('完成')) : null
          )
        ))
      }
      const STAGE2_STYLE = `
        .sd-quick { display:flex; flex-direction:column; gap:8px; width:100%; height:100%; min-height:0; color:var(--sd-text,#dbe7ef); }
        .sd-quick-head { display:flex; gap:8px; align-items:center; flex-wrap:wrap; } .sd-quick-head input { flex:1; min-width:160px; }
        .sd-input, .sd-select, .sd-textarea { background:var(--sd-field,#101b24); color:inherit; border:1px solid var(--sd-border,#2a4051); border-radius:6px; padding:6px 8px; font:inherit; font-size:12px; } .sd-textarea { resize:vertical; min-height:64px; width:100%; } .sd-input:focus,.sd-select:focus,.sd-textarea:focus,.sd-btn:focus-visible,.sd-row:focus-visible,.sd-menu button:focus-visible { outline:2px solid var(--sd-focus,#6cc7ff); outline-offset:2px; }
        .sd-quick-list { flex:1; overflow:auto; display:flex; flex-direction:column; gap:3px; text-align:left; } .sd-quick-label { font-size:10px; letter-spacing:.08em; color:var(--sd-muted,#8fa6b6); padding:7px 7px 3px; }
        .sd-row { display:flex; align-items:center; gap:8px; min-height:34px; width:100%; text-align:left; color:inherit; background:transparent; border:1px solid transparent; border-radius:6px; padding:5px 8px; cursor:pointer; } .sd-row:hover,.sd-row[data-selected='true'] { background:rgba(108,199,255,.12); border-color:rgba(108,199,255,.38); } .sd-row:disabled { opacity:.45; cursor:not-allowed; } .sd-row-main { flex:1; min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .sd-row-meta { font-size:10px; color:var(--sd-muted,#8fa6b6); white-space:nowrap; }
        .sd-session-tabs { display:flex; gap:4px; padding:5px 8px 0; overflow-x:auto; border-bottom:1px solid var(--sd-border,#2a4051); flex:none; } .sd-session-tab { display:flex; align-items:center; gap:5px; padding:4px 7px; border:1px solid var(--sd-border,#2a4051); border-bottom:none; border-radius:6px 6px 0 0; background:transparent; color:inherit; white-space:nowrap; font-size:11px; } .sd-session-tab[aria-selected='true'] { background:rgba(108,199,255,.14); } .sd-tab-close { background:transparent; border:0; color:inherit; cursor:pointer; padding:0 3px; border-radius:4px; }
        .sd-overlay2 { position:fixed; inset:0; z-index:10050; background:rgba(3,10,17,.68); display:flex; align-items:center; justify-content:center; padding:20px; } .sd-dialog { background:var(--sd-panel,#12212d); color:var(--sd-text,#e2edf5); border:1px solid var(--sd-border,#345067); border-radius:12px; box-shadow:0 24px 80px rgba(0,0,0,.5); width:min(920px,96vw); max-height:92vh; display:flex; flex-direction:column; overflow:hidden; } .sd-dialog.small { width:min(520px,96vw); } .sd-dialog-head { display:flex; align-items:center; justify-content:space-between; padding:12px 16px; border-bottom:1px solid var(--sd-border,#2a4051); font-weight:650; } .sd-dialog-body { padding:14px 16px; overflow:auto; flex:1; min-height:0; } .sd-dialog-foot { display:flex; justify-content:flex-end; gap:8px; align-items:center; padding:10px 16px; border-top:1px solid var(--sd-border,#2a4051); }
        .sd-fp { font-family:ui-monospace,Consolas,monospace; font-size:12px; overflow-wrap:anywhere; padding:8px; background:rgba(0,0,0,.22); border-radius:6px; margin:5px 0; } .sd-warn { border-left:3px solid #e4ae57; padding:8px 10px; background:rgba(228,174,87,.1); border-radius:4px; margin:8px 0; } .sd-error-text { color:#ff9b9b; font-size:12px; } .sd-ok-text { color:#85ddb0; font-size:12px; }
        .sd-editor-tabs { display:flex; flex-wrap:wrap; gap:4px; margin-bottom:12px; } .sd-editor-tabs button { border:1px solid var(--sd-border,#2a4051); background:transparent; color:inherit; padding:5px 9px; border-radius:6px; cursor:pointer; } .sd-editor-tabs button[aria-selected='true'] { background:rgba(108,199,255,.16); border-color:#6cc7ff; } .sd-form-grid { display:grid; grid-template-columns:1fr 1fr; gap:10px 12px; } .sd-field { display:flex; flex-direction:column; gap:4px; font-size:12px; min-width:0; } .sd-field.wide { grid-column:1/-1; } .sd-field input:not([type=checkbox]):not([type=radio]),.sd-field select,.sd-field textarea { width:100%; box-sizing:border-box; } .sd-field [aria-invalid='true'] { border-color:#ff8585; } .sd-field small { color:var(--sd-muted,#8fa6b6); }
        .sd-manager { width:min(1180px,97vw); height:min(780px,94vh); } .sd-manager-toolbar { display:flex; flex-wrap:wrap; gap:6px; align-items:center; padding:8px 12px; border-bottom:1px solid var(--sd-border,#2a4051); } .sd-manager-toolbar .sd-input { max-width:230px; } .sd-manager-main { display:grid; grid-template-columns:190px minmax(0,1fr); flex:1; min-height:0; } .sd-tree-pane { border-right:1px solid var(--sd-border,#2a4051); padding:8px; overflow:auto; display:flex; flex-direction:column; gap:3px; } .sd-table-wrap { overflow:auto; min-width:0; } .sd-table { border-collapse:separate; border-spacing:0; table-layout:fixed; width:max-content; min-width:100%; font-size:12px; } .sd-table th { position:sticky; top:0; z-index:1; background:var(--sd-panel,#12212d); text-align:left; padding:0; border-bottom:1px solid var(--sd-border,#2a4051); user-select:none; } .sd-th-btn { background:transparent; border:0; color:inherit; padding:8px 10px; width:100%; text-align:left; cursor:pointer; font-weight:600; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; } .sd-col-resizer { position:absolute; right:0; top:0; width:7px; height:100%; cursor:col-resize; } .sd-table th { position:sticky; } .sd-table th .sd-th-wrap { position:relative; }
        .sd-table td { padding:7px 10px; border-bottom:1px solid rgba(255,255,255,.06); overflow:hidden; text-overflow:ellipsis; white-space:nowrap; vertical-align:middle; } .sd-table tr[data-selected='true'] td { background:rgba(108,199,255,.12); } .sd-table tr[data-deleted='true'] td { opacity:.55; font-style:italic; } .sd-name-cell { display:flex; align-items:center; gap:5px; min-width:0; } .sd-name-cell button { overflow:hidden; text-overflow:ellipsis; white-space:nowrap; background:transparent; color:inherit; border:0; cursor:pointer; text-align:left; padding:0; }
        .sd-menu { position:fixed; z-index:10080; min-width:170px; padding:5px; border-radius:8px; border:1px solid var(--sd-border,#345067); background:var(--sd-panel,#12212d); box-shadow:0 12px 40px rgba(0,0,0,.5); display:flex; flex-direction:column; } .sd-menu button { background:transparent; border:0; color:inherit; padding:7px 10px; text-align:left; border-radius:5px; cursor:pointer; font-size:12px; } .sd-menu button:hover:not(:disabled),.sd-menu button:focus-visible { background:rgba(108,199,255,.15); } .sd-menu button:disabled { opacity:.45; cursor:not-allowed; } .sd-menu hr { border:0; border-top:1px solid var(--sd-border,#2a4051); margin:4px 0; }
        .sd-session-connect { display:flex; flex-direction:column; gap:10px; overflow:hidden; } .sd-session-connect .sd-list { max-height:92px; overflow:auto; flex:none; } .sd-session-connect .sd-empty { height:auto; min-height:62px; padding:7px; } .sd-session-connect .sd-empty strong { font-size:12px; } .sd-session-connect .sd-quick { flex:1; min-height:0; } .sd-session-connect .sd-quick-head { gap:5px; } .sd-session-connect .sd-quick-head .sd-btn { padding:5px 7px; font-size:11px; }
        .sd-toast { z-index:10100 !important; } .sd-saved-pill { font-size:10px; padding:1px 6px; border-radius:10px; background:rgba(133,221,176,.14); color:#85ddb0; }
        .sd-import-dialog { width:min(940px,96vw); }
        .sd-import-file { display:flex; flex-direction:column; gap:7px; padding:14px; border:1px dashed var(--sd-border,#2a4051); border-radius:8px; background:rgba(0,0,0,.12); }
        .sd-import-file input { color:inherit; max-width:100%; } .sd-import-notes { margin-top:12px; color:var(--sd-muted,#8fa6b6); font-size:12px; line-height:1.55; } .sd-import-notes p { margin:6px 0; }
        .sd-import-summary { display:flex; flex-wrap:wrap; gap:6px 12px; align-items:center; padding:9px 10px; margin-bottom:8px; border-radius:7px; background:rgba(108,199,255,.08); font-size:12px; }
        .sd-import-warnings { margin:6px 0 10px; padding:8px 8px 8px 26px; font-size:11px; line-height:1.5; color:#e7c783; border:1px solid #625234; border-radius:7px; background:#f0b96512; }
        .sd-import-tablewrap { overflow:auto; max-height:330px; border:1px solid var(--sd-border,#2a4051); border-radius:7px; } .sd-import-table { width:100%; border-collapse:collapse; font-size:12px; } .sd-import-table th { text-align:left; position:sticky; top:0; background:var(--sd-panel,#12212d); z-index:1; white-space:nowrap; } .sd-import-table th,.sd-import-table td { padding:6px 8px; border-bottom:1px solid rgba(255,255,255,.07); vertical-align:top; } .sd-import-table tr:last-child td { border-bottom:0; } .sd-import-table td:nth-child(6) { overflow-wrap:anywhere; } .sd-import-status { white-space:nowrap; } .sd-import-status.ready { color:#85ddb0; } .sd-import-status.existing,.sd-import-status.duplicate { color:#e7c783; } .sd-import-status.invalid { color:#ef9999; } .sd-import-reason { color:var(--sd-muted,#8fa6b6); font-size:11px; } .sd-import-reason.invalid { color:#ef9999; }
        .sd-import-done { padding:6px 0; line-height:1.65; } .sd-import-done p { margin:8px 0; }
        /* Stage 01 accessibility: token-driven focus rings, light/dark surfaces and clear selected-vs-focused states. */
        .sd-root .sd-tabs { padding:6px 8px 6px; }
        .sd-root .sd-tab:focus-visible { outline-offset:3px; }
        .sd-root .sd-row:focus-visible { outline-offset:-2px; }
        .sd-root [role="tabpanel"]:focus-visible { outline-offset:-2px; }
        .sd-root .sd-layout-field input[type="range"]:focus-visible { outline-offset:4px; }
        .sd-root .xd-term-screen:has(.xd-term-capture:focus-visible) { outline:2px solid var(--sd-focus) !important; outline-offset:-2px !important; }
        .sd-root .sd-btn:not(.primary):not(.danger):hover:not(:disabled) { border-color:color-mix(in srgb,var(--sd-text) 45%,var(--sd-border)); background:color-mix(in srgb,var(--sd-text) 10%,var(--sd-panel2)); }
        .sd-root .sd-tab[aria-selected="true"] { color:var(--sd-text); background:color-mix(in srgb,var(--sd-accent2) 14%,transparent); border-color:color-mix(in srgb,var(--sd-accent2) 55%,var(--sd-border)); }
        .sd-root .sd-session-tab { color:var(--sd-text); }
        .sd-root .sd-session-tab[data-selected="true"] { background:color-mix(in srgb,var(--sd-accent) 20%,var(--sd-panel2)); border-color:color-mix(in srgb,var(--sd-accent) 70%,var(--sd-border)); box-shadow:inset 0 2px 0 var(--sd-accent); }
        .sd-root .sd-session-tab > button[role="tab"] { appearance:none; background:transparent; color:inherit; border:0; border-radius:4px; padding:2px 3px; margin:0; font:inherit; font-size:11px; line-height:1.4; cursor:pointer; }
        .sd-root .sd-session-tab > button[role="tab"]:focus-visible { outline:2px solid var(--sd-focus); outline-offset:2px; }
        .sd-root .sd-session-tab .sd-tab-close:focus-visible { outline-offset:1px; }
        .sd-root .sd-modal { border-color:var(--sd-border); }
        .sd-root .sd-modal-foot { background:color-mix(in srgb,var(--sd-text) 3%,transparent); }
        .sd-root .sd-modal-message.error { color:color-mix(in srgb,var(--sd-danger) 62%,var(--sd-text)); }
        .sd-root .sd-modal-message.ok { color:color-mix(in srgb,var(--sd-accent) 55%,var(--sd-text)); }
        .sd-root .sd-confirm-body { color:var(--sd-text); }
        .sd-root .sd-nav { background:color-mix(in srgb,var(--sd-text) 4%,transparent); }
        .sd-root .sd-nav button[aria-selected="true"] { color:var(--sd-text); background:color-mix(in srgb,var(--sd-accent2) 16%,transparent); border-color:color-mix(in srgb,var(--sd-accent2) 55%,var(--sd-border)); }
        .sd-root .sd-setting { border-bottom-color:color-mix(in srgb,var(--sd-text) 10%,transparent); }
        .sd-root .sd-setting select { background:var(--sd-bg); color:var(--sd-text); border-color:var(--sd-border); }
        .sd-root .sd-switch:not(:checked) { border-color:color-mix(in srgb,var(--sd-text) 32%,var(--sd-border)); background:color-mix(in srgb,var(--sd-text) 16%,var(--sd-panel)); }
        .sd-root .sd-apply-tag { color:var(--sd-muted); border-color:var(--sd-border); }
        .sd-root .sd-apply-tag.deferred { color:color-mix(in srgb,var(--sd-warn) 55%,var(--sd-text)); border-color:color-mix(in srgb,var(--sd-warn) 45%,var(--sd-border)); }
        .sd-root .sd-key-help { margin:0; padding:10px 12px; border:1px solid var(--sd-border); border-radius:8px; background:color-mix(in srgb,var(--sd-text) 4%,transparent); font-size:11.5px; line-height:1.7; color:var(--sd-text); }
        .sd-root .sd-key-help h2 { margin:0 0 4px; font-size:12px; color:var(--sd-text); }
        .sd-root .sd-key-help ul { margin:0; padding-left:18px; }
        .sd-root .sd-key-help li { margin:0; }
        .sd-root .sd-storage-dialog { width:min(1180px,97vw); height:min(840px,94vh); }
        .sd-root .sd-storage-body { padding:0; display:flex; flex-direction:column; min-height:0; overflow:hidden; }
        .sd-root .sd-storage-body > .xd-tool.xd-storage { flex:1 1 auto; min-height:0; height:auto; background:var(--sd-panel); color:var(--sd-text); }
      `;
      const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
      const MANAGER_CLOSE_KEY = 'shelldock.manager.closeAfterConnect.v1';
      function normalizeSearchText(value) { return String(value == null ? '' : value).normalize('NFC').toLocaleLowerCase(); }
      function searchTokens(query) { return normalizeSearchText(query).trim().split(/\s+/).filter(Boolean); }
      function hostMatches(host, query) { const tokens = searchTokens(query); if (!tokens.length) return true; const hay = normalizeSearchText([host.name, host.address, String(host.port), host.username, host.note].join(' ')); return tokens.every(token => hay.includes(token)); }
      function sessionSearchMatches(tabs, query) { const tokens = searchTokens(query); if (!tokens.length) return []; return (tabs || []).filter(tab => tab && tab.status !== 'empty' && tokens.every(token => normalizeSearchText(tabLabel(tab) + ' ' + String(tab.title || '')).includes(token))); }
      function quickEntries(hosts, query = '') { const active = hosts.filter(h => !h.deletedAt); const tokens = searchTokens(query); if (tokens.length) return { search: true, matches: active.filter(h => hostMatches(h, query)) }; const recent = active.filter(h => typeof h.lastConnectAt === 'string' && h.lastConnectAt).sort((a, b) => (b.lastConnectAt || '').localeCompare(a.lastConnectAt || '') || (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id))).slice(0, 30); const seen = new Set(recent.map(h => h.id)); const others = active.filter(h => !seen.has(h.id)).sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id))); return { search: false, recent, others }; }
      function validateHostDraft(draft) { const errors = {}; if (!String(draft.name || '').trim()) errors.name = '请填写连接名称'; if (!String(draft.address || '').trim()) errors.address = '请填写主机地址'; else if (/[\s/\\]/.test(draft.address.trim())) errors.address = '地址只填主机名或 IP，不含空白和斜线'; if (!String(draft.username || '').trim()) errors.username = '请填写用户名'; else if (/\s/.test(draft.username.trim())) errors.username = '用户名不能包含空白'; const rawPort = String(draft.port ?? '').trim(); const port = rawPort === '' ? 22 : (/^[0-9]+$/.test(rawPort) ? Number(rawPort) : NaN); if (!Number.isInteger(port) || port < 1 || port > 65535) errors.port = '端口必须是 1–65535 的整数（可留空使用 22）'; if (!['password', 'privateKey'].includes(draft.authType)) errors.authType = '请选择认证方式'; if (draft.authType === 'privateKey' && !String(draft.privateKeyPath || '').trim()) errors.privateKeyPath = '请填写本机私钥文件路径'; if (!['direct','socks5','http'].includes(draft.proxyMode)) errors.proxyMode = '请选择直连、SOCKS5 或 HTTP 代理'; else if (draft.proxyMode !== 'direct') { const ph = String(draft.proxyHost || '').trim(); if (!ph) errors.proxyHost = '请填写代理主机'; else if (ph.length > 255 || /[\s/\\@]/.test(ph)) errors.proxyHost = '代理主机不含空白、斜线或 @，最多 255 字符'; const pp = String(draft.proxyPort ?? '').trim(); if (!/^[0-9]+$/.test(pp) || Number(pp) < 1 || Number(pp) > 65535) errors.proxyPort = '代理端口必须是 1–65535 的整数'; } const ka = String(draft.terminalKeepalive ?? '').trim(); if (ka !== 'inherit' && (!/^[0-9]+$/.test(ka) || Number(ka) < 0 || Number(ka) > 3600)) errors.terminalKeepalive = '保活间隔必须是继承、关闭（0）或 0–3600 之间的整数秒'; return { errors, port }; }
      function sortManagerHosts(hosts, sort) { if (!sort || !sort.key) return hosts; const dir = sort.dir === 'desc' ? -1 : 1; return [...hosts].sort((a, b) => { const av = a[sort.key], bv = b[sort.key]; const cmp = sort.key === 'port' ? Number(av) - Number(bv) : String(av == null ? '' : av).localeCompare(String(bv == null ? '' : bv), 'zh-CN', { numeric: true, sensitivity: 'base' }); return cmp * dir || (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id)); }); }
      function folderPathNames(folders, parentId) { const names = []; const byId = new Map(folders.map(f => [f.id, f])); const seen = new Set(); let cur = parentId; while (cur && byId.has(cur) && !seen.has(cur)) { seen.add(cur); const f = byId.get(cur); names.unshift(f.name); cur = f.parentId; } return names; }
      function MoveDialog({ request, folders, onCancel, onConfirm }) { const [target, setTarget] = useState(''); const [busy, setBusy] = useState(false); const ref = useRef(null); useEffect(() => { if (request) { setTarget(''); setBusy(false); setTimeout(() => ref.current?.querySelector('select')?.focus?.(), 0); } }, [request]); if (!request) return null; const blocked = new Set(); if (request.kind === 'folder') { let changed = true; blocked.add(request.node.id); while (changed) { changed = false; for (const f of folders) if (f.parentId && blocked.has(f.parentId) && !blocked.has(f.id)) { blocked.add(f.id); changed = true; } } } const options = folders.filter(f => !f.deletedAt && !blocked.has(f.id)); return h('div', { className:'sd-overlay2', onMouseDown: e => { if (e.target === e.currentTarget && !busy) onCancel(); } }, h('div', { className:'sd-dialog small', role:'dialog', 'aria-modal':true, 'aria-label':t('移动到文件夹'), ref, onKeyDown: e => { if (e.key === 'Escape' && !busy) { e.preventDefault(); onCancel(); } } }, h('header', { className:'sd-dialog-head' }, t('移动「') + request.node.name + t('」'), h('button', { className:'sd-iconbtn', onClick:onCancel, disabled:busy, 'aria-label':t('关闭移动对话框') }, actionIcon('close'))), h('div', { className:'sd-dialog-body' }, h('label', { className:'sd-field' }, t('目标文件夹'), h('select', { className:'sd-select', value:target, onChange:e => setTarget(e.target.value) }, h('option', { value:'' }, t('根目录（不放入文件夹）')), options.map(f => h('option', { key:f.id, value:f.id }, folderPathNames(folders, f.id).join(' / '))))), h('p', { style:{fontSize:'12px',color:'var(--sd-muted)'} }, t('移动只改变位置，不改名称、地址、凭据或其它文件夹的内容。'))), h('footer', { className:'sd-dialog-foot' }, h('button', { className:'sd-btn ghost', onClick:onCancel, disabled:busy }, t('取消')), h('button', { className:'sd-btn primary', disabled:busy, onClick:async () => { setBusy(true); try { await onConfirm(target || null); } finally { setBusy(false); } } }, busy ? t('移动中…') : t('移动到此处'))))); }
      function NameDialog({ request, onCancel, onConfirm }) { const [name, setName] = useState(''); const [error, setError] = useState(''); const [busy, setBusy] = useState(false); const ref = useRef(null); useEffect(() => { if (request) { setName(request.node?.name || ''); setError(''); setBusy(false); setTimeout(() => { const input = ref.current?.querySelector('input'); input?.focus?.(); input?.select?.(); }, 0); } }, [request]); if (!request) return null; const isTab = request.mode === 'session'; const title = isTab ? t('重命名会话') : request.mode === 'rename' ? t('重命名文件夹') : t('新建文件夹'); const submit = async () => { if (busy) return; if (!name.trim()) { setError(isTab ? '会话名称不能为空' : '文件夹名称不能为空'); return; } setBusy(true); setError(''); try { await onConfirm(name); } catch (err) { setError(err); } finally { setBusy(false); } }; return h('div', { className:'sd-overlay2', onMouseDown:e => { if (e.target === e.currentTarget && !busy) onCancel(); } }, h('div', { className:'sd-dialog small', role:'dialog', 'aria-modal':true, 'aria-label':title, ref, onKeyDown:e => { if (e.key === 'Escape' && !busy) { e.preventDefault(); onCancel(); } } }, h('header', { className:'sd-dialog-head' }, title, h('button', { className:'sd-iconbtn', onClick:onCancel, disabled:busy, 'aria-label':isTab ? t('关闭会话重命名对话框') : t('关闭文件夹对话框') }, actionIcon('close'))), h('form', { className:'sd-dialog-body', onSubmit:e => { e.preventDefault(); submit(); } }, h('label', { className:'sd-field' }, isTab ? t('会话名称') : t('文件夹名称'), h('input', { className:'sd-input', value:name, autoComplete:'off', 'aria-invalid':Boolean(error), onChange:e => { setName(e.target.value); setError(''); } })), h('small', { style:{display:'block',marginTop:'6px',color:'var(--sd-muted)'} }, isTab ? t('仅修改当前标签，重新连接后仍保留。') : t('新文件夹的父级：') + (request.parentName || t('根目录')) + t('。同级名称不能重复（不区分大小写）。')), error ? h('div', { className:'sd-error-text', role:'alert', style:{marginTop:'8px'} }, errorText(error)) : null, h('footer', { className:'sd-dialog-foot', style:{padding:'12px 0 0',marginTop:'10px'} }, h('button', { type:'button', className:'sd-btn ghost', onClick:onCancel, disabled:busy }, t('取消')), h('button', { type:'submit', className:'sd-btn primary', disabled:busy }, busy ? t('保存中…') : request.mode !== 'create' ? t('保存名称') : t('创建文件夹')))))); }
      const EDITOR_TABS = [['basic','基础信息'],['auth','SSH 认证'],['terminal','终端覆盖'],['jump','代理与跳板'],['tunnel','隧道'],['exec','exec 通道']];
      function LocalFilePicker({ open, initialPath, onCancel, onSelect }) {
        const [directory, setDirectory] = useState(''); const [parent, setParent] = useState(null); const [entries, setEntries] = useState([]); const [selected, setSelected] = useState(null); const [error, setError] = useState(''); const [loading, setLoading] = useState(false); const [go, setGo] = useState(''); const generation = useRef(0); const ref = useRef(null); const goDirty = useRef(false);
        const join = name => { const separator = directory.includes('\\') ? '\\' : '/'; return directory.replace(/[\\/]+$/, '') + separator + name };
        const load = async directoryToRead => { const ticket = ++generation.current; setLoading(true); setError(''); try { const data = await api('/local-files' + (directoryToRead ? '?directory=' + encodeURIComponent(directoryToRead) : '')); if (ticket !== generation.current) return; setDirectory(data.directory); if (!goDirty.current) setGo(data.directory); setParent(data.parent); setEntries(data.entries); setSelected(data.selectedFile || null); if (data.truncated) setError('目录条目超过 500 个，只显示前 500 项；可直接输入完整路径后按 Enter。'); } catch (e) { if (ticket === generation.current) { setError(e); setEntries([]); } } finally { if (ticket === generation.current) setLoading(false); } };
        useEffect(() => { if (!open) { generation.current++; goDirty.current = true; setLoading(true); return; } goDirty.current = false; load(initialPath || ''); return () => { generation.current++; }; }, [open, initialPath]);
        useEffect(() => { if (open) setTimeout(() => ref.current?.querySelector('button, input')?.focus?.(), 0); }, [open]);
        if (!open) return null;
        const choose = () => { if (selected) onSelect(selected); };
        return h('div', { className:'sd-overlay2', style:{zIndex:40}, onMouseDown:e => { if (e.target === e.currentTarget) onCancel(); } }, h('div', { className:'sd-dialog', role:'dialog', 'aria-modal':true, 'aria-label':t('选择本机私钥文件'), ref, style:{width:'min(680px,96vw)'}, onKeyDown:e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); onCancel(); } } }, h('header', { className:'sd-dialog-head' }, t('选择本机私钥文件'), h('button', { type:'button', className:'sd-iconbtn', onClick:onCancel, 'aria-label':t('关闭文件选择') }, actionIcon('close'))), h('div', { className:'sd-dialog-body' }, h('form', { style:{display:'flex',gap:'6px',marginBottom:'8px'}, onSubmit:e => { e.preventDefault(); goDirty.current = false; load(go.trim()); } }, h('button', { type:'button', className:'sd-btn ghost', disabled:!parent || loading, onClick:() => { goDirty.current = false; load(parent); } }, t('上一级')), h('label', { style:{flex:1} }, h('span', { className:'sd-sr-only' }, t('当前目录路径')), h('input', { className:'sd-input', 'aria-label':t('当前目录路径'), value:go, spellCheck:false, autoComplete:'off', onChange:e => { goDirty.current = true; setSelected(null); setGo(e.target.value); } })), h('button', { type:'submit', className:'sd-btn ghost', disabled:loading }, t('前往'))), h('p', { style:{fontSize:'11px',color:'var(--sd-muted)',margin:'0 0 8px',wordBreak:'break-all'}, 'aria-live':'polite' }, loading ? t('正在读取目录…') : t('当前目录：') + directory), error ? h('div', { className:'sd-banner error', role:'alert', style:{marginBottom:'8px'} }, errorText(error)) : null, h('div', { role:'listbox', 'aria-label':t('目录与文件'), 'aria-busy':loading, style:{maxHeight:'min(52vh,420px)',overflow:'auto',border:'1px solid var(--sd-border)',borderRadius:'8px',padding:'4px'} }, entries.length === 0 && !loading ? h('div', { style:{padding:'14px',color:'var(--sd-muted)'} }, t('此目录没有可读取的文件或文件夹。')) : entries.map(entry => { const full = join(entry.name); const chosen = selected === full; return h('button', { type:'button', key:entry.name, role:'option', 'aria-selected':chosen, title:full, style:{display:'flex',gap:'8px',width:'100%',textAlign:'left',padding:'7px 8px',border:'1px solid ' + (chosen ? 'var(--sd-accent)' : 'transparent'),borderRadius:'6px',background:chosen ? 'var(--sd-hover)' : 'transparent',color:'var(--sd-text)'}, onClick:() => { if (entry.kind === 'directory') { goDirty.current = false; load(full); } else setSelected(full); }, onDoubleClick:() => { if (entry.kind === 'file') onSelect(full); } }, h('span', { 'aria-hidden':true }, entry.kind === 'directory' ? '📁' : '📄'), h('span', { style:{flex:1,wordBreak:'break-all'} }, entry.name, entry.kind === 'directory' ? ' /' : ''), h('span', { style:{fontSize:'11px',color:'var(--sd-muted)'} }, entry.kind === 'directory' ? t('文件夹') : entry.size + ' B')) }) ), h('p', { style:{fontSize:'12px',color:'var(--sd-muted)',margin:'8px 0 0'}, 'aria-live':'polite' }, selected ? t('已选文件：') + selected : t('未选文件。可进入子文件夹、选择文件，或直接输入完整文件路径后按 Enter。仅读取文件名与大小，不展示或上传内容。')), h('footer', { className:'sd-dialog-foot' }, h('button', { type:'button', className:'sd-btn ghost', onClick:onCancel }, t('取消')), h('button', { type:'button', className:'sd-btn primary', disabled:loading || !selected, onClick:choose }, t('选择此文件'))))));
      }
      function HostEditor({ editor, folders, hosts = [], credentialsAvailable, terminalSettings = {}, onClose, onSaved, notify, dialogRef }) {
        const initial = editor.initial || {};
        const [tab, setTab] = useState('basic');
        const [draft, setDraft] = useState({ name: initial.name || '', address: initial.address || '', port: initial.port == null ? '22' : String(initial.port), username: initial.username || '', note: initial.note || '', folderId: initial.folderId || '', authType: initial.authType || 'password', privateKeyPath: initial.privateKeyPath || '', password: '', passphrase: '', remember: true, clearCredential: false, terminalEncoding: initial.options?.terminal?.encoding || 'inherit', terminalTerm: initial.options?.terminal?.term || 'inherit', terminalBackspace: initial.options?.terminal?.backspace || 'inherit', terminalKeepalive: String(initial.options?.terminal?.keepaliveSeconds ?? 'inherit'), terminalKeepaliveCustom: !['inherit','0','30','60'].includes(String(initial.options?.terminal?.keepaliveSeconds ?? 'inherit')), jumpHostId: initial.options?.jump?.hostId || '', proxyMode: initial.options?.proxy?.mode || 'direct', proxyHost: initial.options?.proxy?.host || '', proxyPort: initial.options?.proxy?.port == null ? '1080' : String(initial.options.proxy.port), execEnabled: initial.options?.exec?.enabled ?? true });
        const [errors, setErrors] = useState({}); const [message, setMessage] = useState({ kind:'', text:'' }); const [busy, setBusy] = useState(false); const [dirty, setDirty] = useState(false); const [deletedConflict, setDeletedConflict] = useState(false); const [revisionConflict, setRevisionConflict] = useState(false); const [pickerOpen, setPickerOpen] = useState(false);
        const editing = Boolean(editor.host && !editor.copy); const original = editor.copy ? null : (editor.host || null); const source = editor.host || null; const configured = Boolean(original?.credential?.configured); const sameAuth = !source || source.authType === draft.authType;
        useEffect(() => { dialogRef.current?.focus?.(); }, []);
        const update = (key, value) => { setDraft(prev => ({ ...prev, [key]: value })); setErrors(prev => { if (!prev[key]) return prev; const next = { ...prev }; delete next[key]; return next; }); setDirty(true); setMessage(prev => (prev.kind === 'error' && (deletedConflict || revisionConflict)) ? prev : { kind:'', text:'' }); };
        const focusField = (key, fallbackTab) => { if (fallbackTab) setTab(fallbackTab); setTimeout(() => { try { dialogRef.current?.querySelector('#sd-host-' + key)?.focus?.(); } catch {} }, 0); };
        const requestClose = () => { if (busy) return; if (dirty && !window.confirm(t('放弃尚未保存的连接草稿？'))) return; onClose(); };
        const save = async (saveAsNew = Boolean(editor.copy)) => { if (busy) return; const check = validateHostDraft(draft); if (Object.keys(check.errors).length) { setErrors(check.errors); const first = Object.keys(check.errors)[0]; const which = ['name','address','port','username'].includes(first) ? 'basic' : first === 'terminalKeepalive' ? 'terminal' : ['proxyMode','proxyHost','proxyPort'].includes(first) ? 'jump' : 'auth'; setTab(which); setMessage({ kind:'error', get text() { return t('请修正标出的字段：') + t(check.errors[first]) + t('。已输入内容仍然保留。'); } }); focusField(first, which); return; }
          const enteredSecret = draft.authType === 'password' ? draft.password : draft.passphrase;
          let credential = { mode:'keep' };
          if (enteredSecret) credential = draft.remember && credentialsAvailable ? { mode:'set', value:enteredSecret } : { mode:'clear' };
          else if (draft.clearCredential || (credentialsAvailable && configured && sameAuth && !draft.remember)) credential = { mode:'clear' };
          const payload = { id: source?.id || null, ...(saveAsNew ? { saveAsNew:true } : {}), ...(original && !saveAsNew ? { baseRevision: original.revision } : {}), name:draft.name, address:draft.address, port:check.port, username:draft.username, note:draft.note, folderId:draft.folderId || null, authType:draft.authType, privateKeyPath:draft.authType === 'privateKey' ? draft.privateKeyPath : null, credential, options:{ terminal:{ encoding:draft.terminalEncoding, term:draft.terminalTerm, backspace:draft.terminalBackspace, keepaliveSeconds:draft.terminalKeepalive === 'inherit' ? 'inherit' : Number(draft.terminalKeepalive) }, jump:{ hostId:draft.jumpHostId || null }, proxy:draft.proxyMode === 'direct' ? { mode:'direct' } : { mode:draft.proxyMode, host:String(draft.proxyHost || '').trim(), port:Number(draft.proxyPort) }, exec:{ enabled:Boolean(draft.execEnabled) } } };
          const oneTimeSecret = enteredSecret && !(draft.remember && credentialsAvailable) ? enteredSecret : null;
          setBusy(true); setMessage({ kind:'', get text() { return t('正在保存…'); } });
          try { const result = await api('/hosts/save', { method:'POST', body:payload }); setBusy(false); setDirty(false); onSaved(result.host, Boolean(saveAsNew), false, oneTimeSecret); }
          catch (error) { setBusy(false); const code = error.code || ''; if (code === 'HOST_DELETED') { setDeletedConflict(true); setMessage({ kind:'error', get text() { return t('该主机已在另一入口被删除，旧 ID 不会写回。可另存为新连接，或放弃草稿。'); } }); return; } if (code === 'REVISION_CONFLICT') { setRevisionConflict(true); setMessage({ kind:'error', get text() { return t('主机已被另一入口更新；本次未覆盖新值。请放弃草稿并重新载入，或保留草稿核对后重试。'); } }); return; } const fieldMap = { INVALID_PORT:'port', INVALID_FOLDER:'folderId', NAME_CONFLICT:'name', FOLDER_NOT_FOUND:'folderId' }; let field = fieldMap[code]; if (code === 'INVALID_HOST') { if (/名称/.test(error.rawMessage || error.message)) field = 'name'; else if (/地址/.test(error.rawMessage || error.message)) field = 'address'; else if (/用户名/.test(error.rawMessage || error.message)) field = 'username'; else if (/备注/.test(error.rawMessage || error.message)) field = 'note'; } if (code === 'INVALID_AUTH_TYPE' || /私钥文件路径/.test(error.rawMessage || error.message)) field = code === 'INVALID_AUTH_TYPE' ? 'authType' : 'privateKeyPath'; if (code === 'INVALID_CREDENTIAL') field = 'password'; const optionField = error.details?.field === 'keepaliveSeconds' ? 'terminalKeepalive' : error.details?.field; if (code === 'JUMP_HOST_UNAVAILABLE' || code === 'JUMP_CYCLE' || optionField === 'jumpHostId') field = 'jumpHostId'; else if (code === 'INVALID_PROXY_CONFIG' || (typeof optionField === 'string' && optionField.startsWith('proxy'))) field = optionField || 'proxyMode'; else if (code === 'INVALID_EXEC_OPTIONS' || optionField === 'execEnabled') field = 'execEnabled'; else if (code === 'INVALID_TERMINAL_OVERRIDE' && typeof optionField === 'string') field = optionField; if (field) { setErrors({ [field]: error }); const fieldTab = ['privateKeyPath','authType','password'].includes(field) ? 'auth' : ['jumpHostId','proxyMode','proxyHost','proxyPort'].includes(field) ? 'jump' : field.startsWith('terminal') ? 'terminal' : field === 'execEnabled' ? 'exec' : field === 'port' ? 'basic' : field === 'folderId' || field === 'name' || field === 'address' || field === 'username' || field === 'note' ? 'basic' : tab; focusField(field, fieldTab); } setMessage({ kind:'error', get text() { return t('未保存：') + errorText(error) + t('。输入内容保留在草稿中。'); } }); }
        };
        const field = (key, label, extra = {}) => h('label', { className:'sd-field' + (extra.wide ? ' wide' : ''), key }, label, extra.multiline ? h('textarea', { id:'sd-host-' + key, className:'sd-textarea', value:draft[key], rows:4, maxLength:4000, 'aria-invalid':Boolean(errors[key]), onChange:e => update(key,e.target.value), placeholder:extra.placeholder || '' }) : extra.options ? h('select', { id:'sd-host-' + key, className:'sd-select', value:draft[key], 'aria-invalid':Boolean(errors[key]), onChange:e => update(key,e.target.value) }, extra.options) : h('input', { id:'sd-host-' + key, className:'sd-input', type:extra.type || 'text', value:draft[key], 'aria-invalid':Boolean(errors[key]), autoComplete:extra.autoComplete || 'off', spellCheck:false, placeholder:extra.placeholder || '', maxLength:extra.maxLength, onChange:e => update(key,e.target.value) }), errors[key] ? h('span', { className:'sd-error-text', id:'sd-err-' + key }, errorText(errors[key])) : extra.hint ? h('small', null, extra.hint) : null);
        let body;
        if (tab === 'basic') body = h('div', { className:'sd-form-grid' }, field('name',t('名称 *'),{ placeholder:t('例如：生产应用服务器') }), field('folderId',t('所在文件夹'),{ options:[h('option',{key:'root',value:''},t('根目录')), ...folders.filter(f => !f.deletedAt).map(f => h('option',{key:f.id,value:f.id},folderPathNames(folders,f.id).join(' / ')))] }), field('address',t('主机地址 *'),{ wide:true, placeholder:t('主机名或 IP（IPv4 / IPv6）') }), field('port',t('端口（留空默认 22）'),{ placeholder:'22' }), field('username',t('用户名 *'),{}), field('note',t('备注'),{ wide:true, multiline:true, placeholder:t('可选。支持多行；Enter 换行，Esc 不提交。') }));
        else if (tab === 'auth') { const pwd = draft.authType === 'password'; body = h('div', { className:'sd-form-grid' }, field('authType',t('认证方式 *'),{ wide:true, options:[h('option',{key:'password',value:'password'},t('密码认证')), h('option',{key:'privateKey',value:'privateKey'},t('私钥文件'))] }), pwd ? field('password', configured && sameAuth ? t('替换密码（已保存，不回显）') : t('密码'),{ wide:true, type:'password', autoComplete:'new-password', placeholder: configured && sameAuth ? t('已保存；留空表示保持不变') : t('输入密码') }) : field('privateKeyPath',t('本机私钥文件路径 *'),{ wide:true, placeholder:t('例如 C:\\Users\\you\\.ssh\\id_ed25519 或 ~/.ssh/id_ed25519') }), pwd ? null : h('div', { className:'sd-field wide' }, h('button', { type:'button', className:'sd-btn ghost', disabled:busy, 'aria-haspopup':'dialog', onClick:() => setPickerOpen(true) }, draft.privateKeyPath ? t('更换私钥文件…') : t('选择私钥文件…')), h('small', { 'aria-live':'polite' }, draft.privateKeyPath ? t('已选文件：') + draft.privateKeyPath : t('尚未选择私钥文件'))), pwd ? null : field('passphrase', configured && sameAuth ? t('替换私钥口令（已保存，不回显）') : t('私钥口令（无口令可留空）'),{ wide:true, type:'password', autoComplete:'new-password', placeholder: configured && sameAuth ? t('已保存；留空保留仅限仍勾选记住时，取消记住会清除') : t('仅加密私钥需要') }), h('div', { className:'sd-field wide' }, h('label', { style:{display:'flex',gap:'6px',alignItems:'center'} }, h('input', { type:'checkbox', checked:draft.remember && credentialsAvailable, disabled:!credentialsAvailable, onChange:e => update('remember', e.target.checked) }), t('在 DSH 凭据服务中记住本次输入的') + (pwd ? t('密码') : t('口令')) + t('（默认勾选）')), h('small', null, credentialsAvailable ? t('勾选时仅保存于 DSH 宿主凭据服务，SQLite 与主机存档只保留主机资料，界面不回显已保存值；取消勾选时：输入的密码或口令只用于保存后立即建立的本次会话，不写入凭据服务；若未输入新值，保存时会清除已保存的旧密码或私钥口令，下次需重新输入。') : t('DSH 凭据服务当前不可用，不能保存密码或口令；仍可用于本次连接，不会降级为明文或写入 SQLite。')), configured ? h('div', { style:{display:'flex',gap:'8px',alignItems:'center',marginTop:'4px'} }, h('span', { className:'sd-saved-pill' }, t('已保存凭据')), h('button', { type:'button', className:'sd-btn ghost', onClick:() => update('clearCredential', !draft.clearCredential) }, draft.clearCredential ? t('撤销清除（保留已保存凭据）') : t('清除已保存凭据'))) : null, draft.clearCredential ? h('small', { className:'sd-error-text' }, t('保存后将删除该连接在 DSH 凭据服务中的记录；下次连接需重新输入。')) : null), pwd ? null : h('div', { className:'sd-field wide' }, h('small', null, t('支持 OpenSSH 私钥；连接时校验文件存在、格式、Unix 权限与口令。文件缺失或口令错误会停止并提示，不会改用其他身份。')))); }
        else if (tab === 'terminal') {
          const inheritedEncoding = terminalSettings['terminal.encoding'] || 'utf-8'; const inheritedKeepalive = terminalSettings['terminal.keepaliveSeconds'] ?? 30;
          const pick = (kind, label, choices, hint) => h('label', { className:'sd-field', key:'terminal-' + kind }, label, h('select', { id:'sd-host-terminal-' + kind, className:'sd-select', value:String(draft['terminal' + kind]), onChange:e => update('terminal' + kind, e.target.value) }, choices.map(([value,text]) => h('option', { key:String(value), value:String(value) }, text))), h('small', null, hint));
          const effectiveEncoding = draft.terminalEncoding === 'inherit' ? inheritedEncoding : draft.terminalEncoding; const effectiveTerm = draft.terminalTerm === 'inherit' ? 'xterm-256color' : draft.terminalTerm; const effectiveBackspace = draft.terminalBackspace === 'inherit' ? 'del' : draft.terminalBackspace; const effectiveKeepalive = draft.terminalKeepalive === 'inherit' ? inheritedKeepalive : /^[0-9]+$/.test(String(draft.terminalKeepalive)) ? Number(draft.terminalKeepalive) : NaN;
          body = h('div', { className:'sd-form-grid' },
            pick('Encoding', t('字符编码'), [['inherit',t('继承全局（当前：') + inheritedEncoding + t('）')],['utf-8','UTF-8'],['gb18030','GB18030']], t('选择“继承”时使用全局终端设置；全局设置改变只影响之后建立的新连接。')),
            pick('Term', t('TERM 类型'), [['inherit',t('继承默认（xterm-256color）')],['xterm-256color','xterm-256color'],['xterm','xterm'],['screen-256color','screen-256color'],['vt100','vt100']], t('只对该主机覆盖；复制连接会保留已选值。')),
            pick('Backspace', t('退格键'), [['inherit',t('继承默认（del）')],['ascii',t('ASCII 退格')],['del',t('DEL（0x7f）')]], t('按主机旧终端习惯选择退格字节，不影响密码或其他输入。')),
            h('label', { className:'sd-field', key:'terminal-Keepalive' }, t('SSH 保活间隔'), h('select', { id:'sd-host-terminal-Keepalive', className:'sd-select', value:draft.terminalKeepaliveCustom ? 'custom' : String(draft.terminalKeepalive), onChange:e => { const v = e.target.value; if (v === 'custom') { update('terminalKeepaliveCustom', true); if (['inherit','0','30','60'].includes(String(draft.terminalKeepalive))) update('terminalKeepalive', String(inheritedKeepalive)); } else { update('terminalKeepaliveCustom', false); update('terminalKeepalive', v); } } }, h('option', { value:'inherit' }, t('继承全局（当前：') + (inheritedKeepalive ? inheritedKeepalive + t(' 秒') : t('禁用')) + t('）')), h('option', { value:'0' }, t('关闭（0）')), h('option', { value:'30' }, t('30 秒')), h('option', { value:'60' }, t('60 秒')), h('option', { value:'custom' }, t('自定义（0–3600 秒）'))), draft.terminalKeepaliveCustom ? h('span', { style:{display:'flex',alignItems:'center',gap:'6px'} }, h('input', { id:'sd-host-terminalKeepalive', className:'sd-input', type:'number', inputMode:'numeric', min:0, max:3600, step:1, value:draft.terminalKeepalive, placeholder:'0–3600', 'aria-label':t('自定义 SSH 保活间隔（秒）'), 'aria-invalid':Boolean(errors.terminalKeepalive), onChange:e => update('terminalKeepalive', e.target.value) }), t('秒')) : null, errors.terminalKeepalive ? h('span', { className:'sd-error-text', role:'alert', id:'sd-err-terminalKeepalive' }, errorText(errors.terminalKeepalive)) : null, h('small', null, t('仅对此主机覆盖；新会话使用保存时的整数秒（0 关闭，最大 3600），已有会话不变。'))),
            h('div', { className:'sd-warn wide', role:'note' }, h('strong', null, t('新会话生效范围：') + effectiveEncoding + ' · ' + effectiveTerm + t(' · 退格 ') + effectiveBackspace + ' · ' + (Number.isFinite(effectiveKeepalive) ? (effectiveKeepalive ? t('保活 ') + effectiveKeepalive + t(' 秒') : t('关闭保活')) : t('保活待填写'))), h('p', null, t('保存后仅影响新建立的会话或重连；已打开会话保留原参数。每段 SSH 链路独立发送 OpenSSH keepalive@openssh.com，连续三次、每次最多等待 15 秒无响应就断开并保留标签供重连。编码、TERM 与退格随会话冻结。'))),
            h('div', { className:'sd-warn wide', role:'note' }, h('strong', null, t('凭据说明')), h('p', null, t('这些终端选项保存在本机 SQLite 的主机记录中，不包含密码、口令或私钥；不会写入全局设置，也不随内容归档导出。'))));
        } else if (tab === 'jump') {
          const choices = hosts.filter(host => !host.deletedAt && host.id !== original?.id).map(host => h('option', { key:host.id, value:host.id }, host.name + ' — ' + host.username + '@' + host.address + ':' + host.port));
          const folderText = host => folderPathNames(folders.filter(folder => !folder.deletedAt), host.folderId || '').join(' / ') || t('根目录');
          const chosen = hosts.find(host => host.id === draft.jumpHostId && !host.deletedAt);
          body = h('div', { className:'sd-form-grid' },
            h('label', { className:'sd-field wide' }, t('通过跳板主机连接'), h('select', { id:'sd-host-jumpHostId', className:'sd-select', value:draft.jumpHostId, 'aria-invalid':Boolean(errors.jumpHostId), 'aria-describedby':'sd-jump-help', onChange:e => update('jumpHostId', e.target.value) }, h('option', { value:'' }, t('不使用跳板（直接连接）')), choices), errors.jumpHostId ? h('small', { className:'sd-error-text', role:'alert' }, errorText(errors.jumpHostId)) : null, h('small', { id:'sd-jump-help' }, t('选择一台已保存的活动主机作为上一跳；跳板自身的跳板会自动组成链路。这里有循环风险的连接不会提供。'))),
            chosen ? h('div', { className:'sd-warn wide', role:'note' }, h('strong', null, t('已选跳板：') + chosen.name), h('p', null, folderText(chosen) + ' · ' + chosen.username + '@' + chosen.address + ':' + chosen.port + t('。连接时将使用这台跳板自己的地址、端口、已保存认证方式与独立主机密钥校验；目标主机密码只发送给目标。请先确保跳板自身的密钥已受信任且凭据可用。'))) : h('div', { className:'sd-warn wide', role:'note' }, h('strong', null, t('直连目标主机')), h('p', null, t('当前不选择跳板。下一跳的参数保存在本机 SQLite，不会写入凭据记录或随内容归档导出。'))),
            h('label', { className:'sd-field' }, t('独立代理类型'), h('select', { id:'sd-host-proxyMode', className:'sd-select', value:draft.proxyMode, 'aria-invalid':Boolean(errors.proxyMode), 'aria-describedby':'sd-proxy-help', onChange:e => update('proxyMode', e.target.value) }, h('option', { value:'direct' }, t('直连（不使用独立代理）')), h('option', { value:'socks5' }, t('SOCKS5 代理')), h('option', { value:'http' }, t('HTTP CONNECT 代理'))), errors.proxyMode ? h('small', { className:'sd-error-text', role:'alert' }, errorText(errors.proxyMode)) : null, h('small', { id:'sd-proxy-help' }, t('代理设置按主机分别保存到本机 SQLite，不写入密码字段。'))) ,
            draft.proxyMode === 'direct' ? null : h('label', { className:'sd-field' }, t('代理主机 *'), h('input', { id:'sd-host-proxyHost', className:'sd-input', value:draft.proxyHost, 'aria-invalid':Boolean(errors.proxyHost), placeholder:t('例如 127.0.0.1 或 proxy.example.test'), autoComplete:'off', spellCheck:false, maxLength:255, onChange:e => update('proxyHost', e.target.value) }), errors.proxyHost ? h('small', { className:'sd-error-text', role:'alert' }, errorText(errors.proxyHost)) : null), draft.proxyMode === 'direct' ? null : h('label', { className:'sd-field' }, t('代理端口 *'), h('input', { id:'sd-host-proxyPort', className:'sd-input', value:draft.proxyPort, 'aria-invalid':Boolean(errors.proxyPort), placeholder:'1–65535', inputMode:'numeric', autoComplete:'off', maxLength:5, onChange:e => update('proxyPort', e.target.value) }), errors.proxyPort ? h('small', { className:'sd-error-text', role:'alert' }, errorText(errors.proxyPort)) : null),
            h('div', { className:'sd-warn wide', role:'note' }, h('strong', null, t('当前边界：实际支持免认证 HTTP CONNECT / SOCKS5，尚不支持代理认证')), h('p', null, t('保存后，新建 SSH 连接会把流量交给此独立代理；已打开的会话保持原路由。配置了跳板时，先经跳板转发到代理，再由代理连接本主机的目标地址。当前只支持无认证的 HTTP CONNECT 与 SOCKS5（无用户名/口令），不保存代理凭据；代理故障会停止连接且不会回退直连。隧道分区仍为未接入入口。'))));
        } else if (tab === 'exec') {
          body = h('div', { className:'sd-exec-options' },
            h('label', { className:'sd-exec-toggle' },
              h('input', { type:'checkbox', id:'sd-host-execEnabled', checked:draft.execEnabled, 'aria-invalid':Boolean(errors.execEnabled), 'aria-describedby':'sd-exec-help', onChange:e => update('execEnabled', e.target.checked) }),
              h('span', null, t('启用 exec 通道（服务器监控）'))),
            h('div', { id:'sd-exec-help', role:'note' },
              h('p', null, t('默认开启。服务器监控、进程、网络和快捷命令会使用额外的 exec 通道。')),
              h('p', null, t('关闭后停止监控和额外查询，不影响终端、SFTP 和跳板转发。修改在新建连接或重连后生效。'))));
        } else { body = h('div', { className:'sd-warn', role:'note' }, h('strong', null, t('隧道尚未接入本阶段')), h('p', null, t('本编辑器保留该分区入口，但没有可提交的字段，也不会假装已保存。当前版本不读取或应用隧道覆盖设置；基础连接与上方跳板转发不受此项影响。'))); }
        return h('div', { className:'sd-overlay2', onMouseDown:e => { if (e.target === e.currentTarget) requestClose(); } }, h('div', { className:'sd-dialog', role:'dialog', 'aria-modal':true, 'aria-label': editing ? t('编辑连接：') + (original?.name || '') : t('新建连接'), tabIndex:-1, ref:dialogRef, style:{width:'min(760px,96vw)'}, onKeyDown:e => { if (e.nativeEvent?.isComposing || e.keyCode === 229) return; if (e.key === 'Escape' && e.target.tagName !== 'TEXTAREA') { e.preventDefault(); e.stopPropagation(); requestClose(); } else if (e.key === 'Enter' && ((e.target.tagName === 'INPUT' && !['checkbox','radio','button'].includes(e.target.type)) || (e.target.tagName === 'SELECT' && !e.target.disabled))) { e.preventDefault(); if (!busy) save(); } } }, h('header', { className:'sd-dialog-head' }, h('div', null, editing ? t('编辑连接 · ') + (original?.name || '') : editor.copy ? t('复制连接（新草稿）') : t('新建连接'), h('div', { style:{fontSize:'10px',fontWeight:400,color:'var(--sd-muted)'} }, editing ? t('仅保存时递增版本；现有会话继续使用旧参数') : t('保存后立即出现在连接页与连接管理器'))), h('button', { className:'sd-iconbtn', onClick:requestClose, disabled:busy, 'aria-label':t('关闭连接编辑器') }, actionIcon('close'))), h('div', { className:'sd-dialog-body' }, h('div', { className:'sd-editor-tabs', role:'tablist', 'aria-label':t('连接编辑器分区') }, EDITOR_TABS.map(([id,source]) => h('button', { key:id, type:'button', role:'tab', 'aria-selected':tab === id, onClick:() => setTab(id) }, t(source)))), body, message.text ? h('div', { className:'sd-banner ' + (message.kind === 'error' ? 'error' : ''), role:message.kind === 'error' ? 'alert' : 'status', style:{marginTop:'12px'} }, message.text) : null, deletedConflict ? h('div', { style:{marginTop:'8px'} }, h('button', { type:'button', className:'sd-btn primary', disabled:busy, onClick:() => save(true) }, t('另存为新连接'))) : null, revisionConflict ? h('div', { style:{marginTop:'8px'} }, h('button', { type:'button', className:'sd-btn ghost', disabled:busy, onClick:async () => { try { const fresh = await api('/bootstrap'); const h2 = (fresh.hosts || []).find(x => x.id === original.id); if (!h2 || h2.deletedAt) { notify(() => t('该连接已不存在，可保留草稿另存为新连接。'),'error'); return; } onSaved(h2, false, true); } catch (e) { notify(() => errorText(e),'error'); } } }, t('放弃草稿并载入最新存档'))) : null), h('footer', { className:'sd-dialog-foot' }, h('span', { style:{marginRight:'auto',fontSize:'11px',color:'var(--sd-muted)'} }, t('Enter 保存 · Esc 取消 · 备注中 Enter 换行')), h('button', { type:'button', className:'sd-btn ghost', onClick:requestClose, disabled:busy }, t('取消')), h('button', { type:'button', className:'sd-btn primary', onClick:() => save(), disabled:busy }, busy ? t('保存中…') : (draft.authType === 'password' ? draft.password : draft.passphrase) && !(draft.remember && credentialsAvailable) ? (editing ? t('保存并连接') : editor.copy ? t('保存副本并连接') : t('创建并连接')) : editing ? t('保存连接') : editor.copy ? t('保存副本') : t('创建连接')))), h(LocalFilePicker, { open:pickerOpen, initialPath:draft.privateKeyPath, onCancel:() => { setPickerOpen(false); setTimeout(() => dialogRef.current?.querySelector('#sd-host-privateKeyPath')?.focus?.(), 0); }, onSelect:value => { update('privateKeyPath', value); setPickerOpen(false); } }));
      }
      function LoginPrompt({ request, credentialsAvailable, onCancel, onSubmit }) { const [secret, setSecret] = useState(''); const [remember, setRemember] = useState(request?.remember !== false); const [busy, setBusy] = useState(false); const [error, setError] = useState(''); const ref = useRef(null); const password = request?.kind === 'password'; useEffect(() => { if (request) { setSecret(''); setRemember(request.remember !== false); setBusy(false); setError(''); setTimeout(() => ref.current?.querySelector('input[type=password]')?.focus?.(), 0); } }, [request]); if (!request) return null; const submit = async () => { if (busy) return; if (!secret.length) { setError(password ? '请输入本次登录密码' : '请输入私钥口令'); return; } setBusy(true); setError(''); try { const result = await onSubmit(secret, remember && credentialsAvailable); if (result && result.keepOpen) { setError(result.message ? result : '认证未完成，请重试'); setSecret(''); setBusy(false); } } catch (err) { setError(err); setSecret(''); setBusy(false); } }; return h('div', { className:'sd-overlay2', onMouseDown:e => { if (e.target === e.currentTarget && !busy) onCancel(); } }, h('div', { className:'sd-dialog small', role:'dialog', 'aria-modal':true, 'aria-label':password ? t('输入 SSH 密码') : t('输入私钥口令'), ref, onKeyDown:e => { if (e.key === 'Escape' && !busy) { e.preventDefault(); onCancel(); } } }, h('header', { className:'sd-dialog-head' }, password ? t('密码登录 · ') + request.host.name : t('私钥口令 · ') + request.host.name, h('button', { className:'sd-iconbtn', onClick:onCancel, disabled:busy, 'aria-label':t('取消登录') }, actionIcon('close'))), h('form', { className:'sd-dialog-body', onSubmit:e => { e.preventDefault(); submit(); } }, h('div', { style:{fontSize:'12px',marginBottom:'9px'} }, request.host.username + '@' + request.host.address + ':' + request.host.port), request.message ? h('div', { className:'sd-warn', role:'status' }, request.message) : null, h('label', { className:'sd-field' }, password ? t('密码（不回显已保存值）') : t('私钥口令'), h('input', { className:'sd-input', type:'password', value:secret, autoComplete:'off', 'aria-invalid':Boolean(error), onChange:e => { setSecret(e.target.value); setError(''); } })), h('label', { style:{display:'flex',gap:'6px',alignItems:'center',fontSize:'12px',marginTop:'10px'} }, h('input', { type:'checkbox', checked:remember && credentialsAvailable, disabled:!credentialsAvailable, onChange:e => setRemember(e.target.checked) }), t('连接成功后记住本次') + (password ? t('密码') : t('口令'))), h('small', { style:{display:'block',marginTop:'5px',color:'var(--sd-muted)'} }, credentialsAvailable ? t('凭据仅存入 DSH 凭据服务；取消或失败不会保存本次输入。') : t('DSH 凭据服务不可用，本次只用于当前连接，不会保存到任何本地文件。')), error ? h('div', { className:'sd-error-text', role:'alert', style:{marginTop:'8px'} }, errorText(error)) : null, h('footer', { className:'sd-dialog-foot', style:{padding:'12px 0 0',marginTop:'12px'} }, h('button', { type:'button', className:'sd-btn ghost', onClick:onCancel, disabled:busy }, t('取消')), h('button', { type:'submit', className:'sd-btn primary', disabled:busy }, busy ? t('正在连接…') : t('登录')))))); }
      function HostKeyDialog({ request, onCancel, onTrust }) { const [busy, setBusy] = useState(false); const ref = useRef(null); useEffect(() => { if (request) { setBusy(false); setTimeout(() => ref.current?.querySelector('button:not(:disabled)')?.focus?.(), 0); } }, [request]); if (!request) return null; const d = request.details || {}; const unknown = request.code === 'HOST_KEY_UNKNOWN'; const key = d.newKey || {}; const old = d.oldKey || {}; return h('div', { className:'sd-overlay2' }, h('div', { className:'sd-dialog small', role:'alertdialog', 'aria-modal':true, 'aria-label':unknown ? t('首次连接：核对主机指纹') : t('主机密钥发生变化'), ref, onKeyDown:e => { if (e.key === 'Escape' && !busy) { e.preventDefault(); onCancel(); } } }, h('header', { className:'sd-dialog-head' }, unknown ? t('首次连接 · 请核对主机指纹') : t('已拒绝登录 · 主机密钥发生变化')), h('div', { className:'sd-dialog-body' }, d.hopName ? h('div', { className:'sd-warn', role:'status' }, h('strong', null, t('正在校验跳板“') + d.hopName + t('”的主机密钥')), h('div', null, request.targetHost ? t('最终目标：') + request.targetHost.name + t('（') + request.targetHost.username + '@' + request.targetHost.address + ':' + request.targetHost.port + t('）。当前核对的是这一台跳板自己的身份，不是目标主机的指纹。') : t('当前核对的是这一台跳板自己的身份。'))) : null, h('div', { style:{fontSize:'12px'} }, request.host.username + '@' + request.host.address + ':' + request.host.port), unknown ? h('p', { style:{fontSize:'12px'} }, (d.hopName ? t('该跳板地址与端口首次用于此连接。') : t('这是首次连接该地址与端口。')) + t('确认信任前不会发送密码或私钥凭据。')) : h('div', { className:'sd-warn', role:'alert' }, h('strong', null, t('主机密钥与已信任记录不同。已停止连接，未发送用户凭据。')), h('div', null, t('旧指纹：')), h('div', { className:'sd-fp' }, (old.algorithm || t('未知算法')) + ' · ' + (old.fingerprint || t('无记录'))), h('div', null, t('新指纹：')), h('div', { className:'sd-fp' }, (key.algorithm || t('未知算法')) + ' · ' + (key.fingerprint || t('无记录')))), unknown ? h('div', null, h('div', { style:{fontSize:'12px',marginTop:'8px'} }, t('算法：') + (key.algorithm || t('未知'))), h('div', { className:'sd-fp', 'data-testid':'hostkey-fingerprint' }, key.fingerprint || t('未知指纹'))) : null, d.guidance ? h('p', { style:{fontSize:'12px',color:'var(--sd-muted)'} }, hostMessage(d.guidance)) : null, unknown ? h('p', { style:{fontSize:'12px',color:'var(--sd-muted)'} }, t('请通过可信渠道核对服务器指纹。信任后保存到 known_hosts，后续连接不再询问。取消不保存，也不会建立会话。')) : h('p', { style:{fontSize:'12px',color:'var(--sd-muted)'} }, t('此对话框不提供静默覆盖。请先核实服务器是否重装或密钥轮换；在可信处理前不要重试发送凭据。'))), h('footer', { className:'sd-dialog-foot' }, h('button', { className:'sd-btn ghost', onClick:onCancel, disabled:busy }, unknown ? t('取消，不连接') : t('关闭')), unknown ? h('button', { className:'sd-btn primary', disabled:busy, onClick:async () => { setBusy(true); try { await onTrust(); } finally { setBusy(false); } } }, busy ? t('正在信任并连接…') : t('核对无误，信任并连接')) : null))); }
      function QuickConnect({ hosts, folders, tabs = [], onConnect, onNew, onManager, onImport, onClearRecent, onSelectTab }) {
        const [query, setQuery] = useState(''); const [expanded, setExpanded] = useState({}); const [selectedKey, setSelectedKey] = useState(null); const refs = useRef({});
        const activeHosts = hosts.filter(x => !x.deletedAt); const activeFolders = folders.filter(x => !x.deletedAt); const entries = quickEntries(hosts, query); const recent = entries.recent || []; const recentIds = new Set(recent.map(x => x.id));
        const rows = []; const byParent = new Map(); for (const f of activeFolders) { const p = f.parentId || ''; if (!byParent.has(p)) byParent.set(p, []); byParent.get(p).push(f); } for (const list of byParent.values()) list.sort((a,b) => a.sortOrder - b.sortOrder || String(a.createdAt).localeCompare(String(b.createdAt)));
        const childHosts = parent => activeHosts.filter(x => (x.folderId || '') === parent && !recentIds.has(x.id)).sort((a,b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')) || (a.sortOrder - b.sortOrder) || String(a.id).localeCompare(String(b.id)));
        const addFolder = (f, depth, inheritedHidden = false) => { const key = 'folder:' + f.id; const hidden = inheritedHidden || recentIds.has('__never__'); rows.push({ type:'folder', key, folder:f, depth }); if (expanded[f.id]) { for (const child of (byParent.get(f.id) || [])) addFolder(child, depth + 1); for (const host of childHosts(f.id)) rows.push({ type:'host', key:'host:' + f.id + ':' + host.id, host, depth:depth + 1 }); } };
        const sessionMatches = entries.search ? sessionSearchMatches(tabs, query) : [];
        if (entries.search) { for (const tab of sessionMatches) rows.push({ type:'session', key:'session:' + tab.key, tab, depth:0 }); for (const host of entries.matches) rows.push({ type:'host', key:'search:' + host.id, host, depth:0 }); } else { if (recent.length) { rows.push({ type:'label', key:'label:recent', label:t('最近连接 · ') + recent.length + ' / 30' }); for (const host of recent) rows.push({ type:'host', key:'recent:' + host.id, host, depth:0 }); } const rootOthers = childHosts(''); const rootFolders = byParent.get('') || []; if (rootOthers.length || rootFolders.length || recent.length) rows.push({ type:'label', key:'label:others', label:t('其他连接') }); for (const f of rootFolders) addFolder(f, 0); for (const host of rootOthers) rows.push({ type:'host', key:'other:' + host.id, host, depth:0 }); }
        const actionable = rows.filter(r => r.type !== 'label');
        useEffect(() => { setSelectedKey(prev => actionable.some(row => row.key === prev) ? prev : (actionable[0]?.key || null)); }, [query, hosts, folders, expanded, tabs]);
        const focusKey = key => { setSelectedKey(key); setTimeout(() => { refs.current[key]?.focus?.(); refs.current[key]?.scrollIntoView?.({ block:'nearest' }); }, 0); };
        const move = delta => { if (!actionable.length) return; const i = actionable.findIndex(r => r.key === selectedKey); const n = i < 0 ? (delta > 0 ? 0 : actionable.length - 1) : Math.max(0, Math.min(actionable.length - 1, i + delta)); focusKey(actionable[n].key); };
        const activate = row => { if (!row) return; setSelectedKey(row.key); if (row.type === 'folder') { setExpanded(prev => ({ ...prev, [row.folder.id]: !prev[row.folder.id] })); } else if (row.type === 'session') { onSelectTab?.(row.tab); } else if (row.type === 'host') onConnect(row.host); };
        return h('div', { className:'sd-quick', onKeyDown:e => { if (e.target.tagName === 'INPUT') return; if (e.key === 'ArrowDown') { e.preventDefault(); move(1); } else if (e.key === 'ArrowUp') { e.preventDefault(); move(-1); } else if (e.key === 'Home') { e.preventDefault(); focusKey(actionable[0]?.key); } else if (e.key === 'End') { e.preventDefault(); focusKey(actionable[actionable.length - 1]?.key); } } }, h('div', { className:'sd-quick-head' }, h('div', { className:'sd-quick-heading' }, h('strong', null, t('服务器')), h('button', { type:'button', className:'sd-btn ghost', onClick:onManager }, t('连接管理器'))), h('input', { className:'sd-input', type:'search', value:query, placeholder:t('搜索名称、地址、用户或备注'), title:t('支持多词搜索，不区分大小写'), 'aria-label':t('搜索连接'), onChange:e => setQuery(e.target.value), onKeyDown:e => { if (e.nativeEvent?.isComposing || e.keyCode === 229) return; if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); e.stopPropagation(); move(e.key === 'ArrowDown' ? 1 : -1); } else if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); activate(actionable.find(row => row.key === selectedKey) || actionable[0]); } else if (e.key === 'Escape' && query) { e.preventDefault(); e.stopPropagation(); setQuery(''); } } }), h('button', { className:activeHosts.length ? 'sd-btn ghost' : 'sd-btn primary', onClick:onNew }, t('新建连接')), h('button', { className:'sd-btn ghost', title:t('打开连接导入预览；先选择文件，只添加新连接'), onClick:onImport }, t('导入连接…')), recent.length && !query ? h('button', { className:'sd-btn ghost', onClick:onClearRecent, title:t('只清除 lastConnectAt，不删除主机和凭据') }, t('清空最近')) : null), rows.length === 0 && activeHosts.length === 0 ? h('div', { className:'sd-empty' }, h('strong', null, query ? t('尚无连接') : t('还没有保存的主机')), h('span', null, query ? t('当前没有可搜索的主机。请先新建或导入连接。') : t('从上方新建或导入 SSH 连接。'))) : rows.length === 0 ? h('div', { className:'sd-empty', role:'status' }, h('strong', null, query ? t('没有匹配的连接') : t('最近连接为空')), h('span', null, query ? t('没有主机匹配「') + query + t('」。搜索覆盖名称、地址、端口、用户名和备注；清空搜索可恢复列表。') : t('暂无最近连接。其余已保存主机仍在其他区，可继续使用或清空搜索。'))) : h('div', { className:'sd-quick-list', role:'listbox', 'aria-label':t('快速连接主机'), 'aria-activedescendant':selectedKey ? 'sd-q-' + selectedKey.replace(/[^a-z0-9]/gi,'-') : undefined }, rows.map(row => row.type === 'label' ? h('div', { key:row.key, className:'sd-quick-label', role:'presentation' }, row.label) : row.type === 'folder' ? h('button', { key:row.key, ref:el => { if (el) refs.current[row.key] = el; }, id:'sd-q-' + row.key.replace(/[^a-z0-9]/gi,'-'), type:'button', role:'option', 'aria-selected':selectedKey === row.key, 'aria-expanded':Boolean(expanded[row.folder.id]), className:'sd-row', 'data-selected':String(selectedKey === row.key), 'data-kind':'folder', 'data-id':row.folder.id, style:{paddingLeft:(8 + row.depth * 18) + 'px'}, onClick:() => setSelectedKey(row.key), onDoubleClick:() => setExpanded(prev => ({ ...prev, [row.folder.id]: !prev[row.folder.id] })), onKeyDown:e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setExpanded(prev => ({ ...prev, [row.folder.id]: !prev[row.folder.id] })); } } }, h('span', { 'aria-hidden':true }, expanded[row.folder.id] ? '▾' : '▸'), h('span', { className:'sd-row-main' }, row.folder.name), h('span', { className:'sd-row-meta' }, t('文件夹'))) : row.type === 'session' ? h('button', { key:row.key, ref:el => { if (el) refs.current[row.key] = el; }, id:'sd-q-' + row.key.replace(/[^a-z0-9]/gi,'-'), type:'button', role:'option', 'aria-selected':selectedKey === row.key, className:'sd-row', 'data-selected':String(selectedKey === row.key), 'data-kind':'session', 'data-id':row.tab.key, style:{paddingLeft:(8 + row.depth * 18) + 'px'}, onClick:() => { setSelectedKey(row.key); onSelectTab?.(row.tab); }, onDoubleClick:() => onSelectTab?.(row.tab), onKeyDown:e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onSelectTab?.(row.tab); } } }, h('span', { 'aria-hidden':true }, '▸'), h('span', { className:'sd-row-main' }, tabLabel(row.tab)), h('span', { className:'sd-row-meta' }, t('会话 · ') + tabPresentation(row.tab).label + (row.tab.title && row.tab.title !== tabLabel(row.tab) ? ' · ' + row.tab.title : ''))): h('button', { key:row.key, ref:el => { if (el) refs.current[row.key] = el; }, id:'sd-q-' + row.key.replace(/[^a-z0-9]/gi,'-'), type:'button', role:'option', 'aria-selected':selectedKey === row.key, className:'sd-row', 'data-selected':String(selectedKey === row.key), 'data-kind':'host', 'data-id':row.host.id, 'data-online':tabs.some(tab => tab.hostId === row.host.id && tab.status === 'connected'), title:row.host.name + ' · ' + endpoint(row.host), style:{paddingLeft:(8 + row.depth * 18) + 'px'}, onClick:() => setSelectedKey(row.key), onDoubleClick:() => onConnect(row.host), onKeyDown:e => { if (e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); onConnect(row.host); } } }, h('svg', { 'aria-hidden':true, width:16, height:16, viewBox:'0 0 20 20', fill:'none', stroke:'currentColor', strokeWidth:1.5 }, h('path', { d:'M2 2h16v6H2z M2 12h16v6H2z M5 5h2 M5 15h2' })), h('span', { className:'sd-row-main' }, row.host.name), h('span', { className:'sd-row-meta' }, row.host.username + '@' + row.host.address + ':' + row.host.port + (row.host.lastConnectAt ? t(' · 最近 ') + row.host.lastConnectAt.slice(0,16).replace('T',' ') : ''))))), h('div', { className:'sd-quick-help' }, t('双击或按 Enter 连接服务器')));
      }
      const MANAGER_COLUMNS = [['name','名称'],['address','地址'],['port','端口'],['username','用户名'],['note','备注']];
      function ConnectionManager({ catalog, includeDeleted, onToggleDeleted, onRefresh, onConnect, onEdit, onCopy, onNewHost, onNewFolder, onRenameFolder, onDeleteHost, onDeleteFolder, onMove, onImport, onOpenVault, closeAfterConnect, onToggleCloseAfter, onClose }) {
        const [query, setQuery] = useState(''); const [expanded, setExpanded] = useState({}); const [scope, setScope] = useState(''); const [sort, setSort] = useState(null); const [selected, setSelected] = useState(null); const [menu, setMenu] = useState(null); const [widths, setWidths] = useState(null); const rowRefs = useRef({}); const menuRef = useRef(null); const dialogRef = useRef(null); const openerRef = useRef(null);
        const activeFolders = catalog.folders.filter(f => !f.deletedAt); const activeHosts = catalog.hosts.filter(x => !x.deletedAt); const byParent = new Map(); for (const f of activeFolders) { const p = f.parentId || ''; if (!byParent.has(p)) byParent.set(p, []); byParent.get(p).push(f); } for (const list of byParent.values()) list.sort((a,b) => a.sortOrder - b.sortOrder || String(a.createdAt).localeCompare(String(b.createdAt)));
        const rows = []; if (query.trim()) { for (const host of sortManagerHosts(activeHosts.filter(x => hostMatches(x, query)), sort)) rows.push({ kind:'host', node:host, depth:0, deleted:false, path: folderPathNames(activeFolders, host.folderId || '').join(' / ') || t('根目录') }); } else { const add = (parent, depth) => { for (const f of (byParent.get(parent) || [])) { rows.push({ kind:'folder', node:f, depth, deleted:false }); if (expanded[f.id]) add(f.id, depth + 1); } const hs = activeHosts.filter(x => (x.folderId || '') === parent); for (const host of sortManagerHosts(hs, sort)) rows.push({ kind:'host', node:host, depth, deleted:false }); }; add(scope, 0); } if (includeDeleted) { for (const f of catalog.folders.filter(x => x.deletedAt && (!query.trim() || hostMatches({ name:x.name, address:'', username:'', note:folderPathNames(catalog.folders, x.parentId || '').join(' / ') }, query)))) rows.push({ kind:'folder', node:f, depth:0, deleted:true }); for (const host of catalog.hosts.filter(x => x.deletedAt && (!query.trim() || hostMatches(x, query)))) rows.push({ kind:'host', node:host, depth:0, deleted:true, path: folderPathNames(catalog.folders, host.folderId || '').join(' / ') || t('根目录') }); }
        const selectedRow = selected ? rows.find(r => r.kind === selected.kind && r.node.id === selected.id) : null; const menuRow = menu ? rows.find(r => r.kind === menu.kind && r.node.id === menu.id) : null; const selectedFolder = selectedRow && selectedRow.kind === 'folder' && !selectedRow.deleted ? selectedRow.node : null; const newParentId = selectedFolder ? selectedFolder.id : (scope || null);
        useEffect(() => { if (selected && !selectedRow) setSelected(null); }, [rows.length, query, scope]); useEffect(() => { if (!menu) return; const focusTimer = setTimeout(() => menuRef.current?.querySelector('button:not(:disabled)')?.focus?.({ preventScroll:true }), 0); const away = event => { if (!menuRef.current?.contains(event.target)) setMenu(null); }; const closeOnScroll = event => { if (event.target !== menuRef.current) setMenu(null); }; document.addEventListener('pointerdown', away, true); window.addEventListener('resize', closeOnScroll); /* A row focused just before Shift+F10 can finish scrolling a frame later; that stale scroll must not dismiss its new menu. Start honoring user scrolls after the opening frame settles. */ const scrollGuard = setTimeout(() => window.addEventListener('scroll', closeOnScroll, true), 60); return () => { clearTimeout(focusTimer); clearTimeout(scrollGuard); document.removeEventListener('pointerdown', away, true); window.removeEventListener('scroll', closeOnScroll, true); window.removeEventListener('resize', closeOnScroll); }; }, [menu]);
        useEffect(() => { const origin = document.activeElement; if (origin && origin !== document.body && !origin.closest?.('[role="dialog"]')) openerRef.current = origin; const first = dialogRef.current?.querySelector('button:not(:disabled),input:not(:disabled),select:not(:disabled),[tabindex="0"]:not(:disabled)'); (first || dialogRef.current)?.focus?.({ preventScroll:true }); return () => { const target = openerRef.current; if (!target || !target.isConnected) return; setTimeout(() => { if (target.isConnected && !document.querySelector('[role="dialog"]')) target.focus?.({ preventScroll:true }); }, 0); }; }, []);
        const focusRow = row => { if (!row) return; setSelected({ kind:row.kind, id:row.node.id }); setTimeout(() => rowRefs.current[row.kind + ':' + row.node.id]?.focus?.(), 0); };
        const moveRow = delta => { if (!rows.length) return; const i = rows.findIndex(r => selected && r.kind === selected.kind && r.node.id === selected.id); focusRow(rows[Math.max(0, Math.min(rows.length - 1, i < 0 ? (delta > 0 ? 0 : rows.length - 1) : i + delta))]); };
        const activate = row => { if (!row) return; if (row.deleted) return; if (row.kind === 'folder') setExpanded(prev => ({ ...prev, [row.node.id]: !prev[row.node.id] })); else onConnect(row.node); };
        const requestDelete = row => { if (!row || row.deleted) return; setMenu(null); if (row.kind === 'host') onDeleteHost(row.node); else onDeleteFolder(row.node); };
        // The dialog (not the viewport) is the menu's containing block, including during animation.
        const showMenuAt = (row, x, y) => {
          const dialog = dialogRef.current; const rect = dialog.getBoundingClientRect();
          setMenu({ x:x - rect.left - dialog.clientLeft, y:y - rect.top - dialog.clientTop, kind:row.kind, id:row.node.id });
        };
        React.useLayoutEffect(() => {
          const el = menuRef.current, parent = dialogRef.current;
          if (!menu || !el || !parent) return;
          el.style.left = Math.max(4, Math.min(menu.x, parent.clientWidth - el.offsetWidth - 4)) + 'px';
          el.style.top = Math.max(4, Math.min(menu.y, parent.clientHeight - el.offsetHeight - 4)) + 'px';
        }, [menu]);
        const openMenu = (e, row) => { e.preventDefault(); e.stopPropagation(); setSelected({ kind:row.kind, id:row.node.id }); showMenuAt(row, e.clientX, e.clientY); };
        const resize = (e, key) => { if (e.button !== undefined && e.button !== 0) return; e.preventDefault(); e.stopPropagation(); const heads = dialogRef.current.querySelectorAll('.sd-table th');
          const measured = Object.fromEntries(MANAGER_COLUMNS.map(([k], i) => [k, heads[i].offsetWidth]));
          const startX = e.clientX, startWidth = measured[key]; const move = ev => setWidths({ ...measured, [key]: Math.max(60, Math.min(520, startWidth + ev.clientX - startX)) }); const up = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up); }; window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', up); };
        const menuItems = row => { if (!row) return []; if (row.deleted) return [{ label:t('已删除项只读'), disabled:true }]; if (row.kind === 'folder') return [{ label:t('新建连接'), action:() => onNewHost(row.node.id) }, { label:t('新建子文件夹'), action:() => onNewFolder(row.node.id) }, { label:t('重命名'), action:() => onRenameFolder(row.node) }, { label:t('移动到…'), action:() => onMove('folder', row.node) }, { label:t('删除文件夹'), action:() => requestDelete(row) }]; return [{ label:t('连接'), action:() => onConnect(row.node) }, { label:t('编辑'), action:() => onEdit(row.node) }, { label:t('复制连接'), action:() => onCopy(row.node) }, { label:t('移动到…'), action:() => onMove('host', row.node) }, { label:t('删除连接'), action:() => requestDelete(row) }]; };
        const onKey = e => { const row = selectedRow; const editable = e.target?.closest?.('input,textarea,select,[contenteditable]'); if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); if (menu) { const target = menuRow; setMenu(null); setTimeout(() => { const el = target && rowRefs.current[target.kind + ':' + target.node.id]; el?.focus?.(); }, 0); } else onClose(); return; } if (editable) return; if (menu) { if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); const btns = Array.from(menuRef.current?.querySelectorAll('button:not(:disabled)') || []); const i = btns.indexOf(document.activeElement); btns[(i + (e.key === 'ArrowDown' ? 1 : -1) + btns.length) % btns.length]?.focus?.(); } return; } if (e.key === 'ArrowDown') { e.preventDefault(); moveRow(1); } else if (e.key === 'ArrowUp') { e.preventDefault(); moveRow(-1); } else if (e.key === 'Home') { e.preventDefault(); focusRow(rows[0]); } else if (e.key === 'End') { e.preventDefault(); focusRow(rows[rows.length - 1]); } else if (e.key === 'Enter' && !e.target.closest('button,input,select')) { e.preventDefault(); activate(row); } else if (e.key === 'F2' && row) { e.preventDefault(); if (!row.deleted) row.kind === 'folder' ? onRenameFolder(row.node) : onEdit(row.node); } else if (e.key === 'Delete' && row) { e.preventDefault(); requestDelete(row); } else if ((e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) && row) { e.preventDefault(); const rect = rowRefs.current[row.kind + ':' + row.node.id]?.getBoundingClientRect?.(); showMenuAt(row, rect ? rect.left + 24 : 30, rect ? rect.top + 24 : 30); } };
        const folderOptions = activeFolders.filter(f => scope === '' || true);
        return h('div', { className:'sd-overlay2', onMouseDown:e => { if (e.target === e.currentTarget) onClose(); } }, h('div', { className:'sd-dialog manager sd-manager', role:'dialog', 'aria-modal':true, 'aria-label':t('连接管理器'), tabIndex:-1, ref:dialogRef, onKeyDown:onKey }, h('header', { className:'sd-dialog-head' }, h('div', null, t('连接管理器'), h('span', { style:{fontWeight:400,fontSize:'11px',color:'var(--sd-muted)',marginLeft:'10px'} }, activeHosts.length + t(' 台主机 · ') + activeFolders.length + t(' 个文件夹'))), h('button', { className:'sd-iconbtn', onClick:onClose, 'aria-label':t('关闭连接管理器') }, actionIcon('close'))),
          h('div', { className:'sd-manager-toolbar', role:'toolbar', 'aria-label':t('连接管理器工具栏') },
            h('div', { className:'sd-manager-actions' }, h('button', { className:'sd-btn primary', onClick:() => onNewHost(newParentId) }, t('新建连接')), h('button', { className:'sd-btn ghost', onClick:() => onNewFolder(newParentId) }, t('新建文件夹')), h('button', { className:'sd-btn ghost', onClick:() => { const all = {}; for (const f of activeFolders) all[f.id] = true; setExpanded(all); } }, t('全部展开')), h('button', { className:'sd-btn ghost', onClick:() => setExpanded({}) }, t('全部折叠')), h('button', { className:'sd-btn ghost', title:t('打开连接导入预览；先选择文件，只添加新连接'), onClick:onImport }, t('导入连接…')), h('button', { className:'sd-btn ghost', title:t('打开托管密钥库说明；私钥文件可在连接编辑器中指定'), onClick:onOpenVault }, t('密钥库（说明）'))),
            h('div', { className:'sd-manager-filters' }, h('label', { style:{display:'flex',gap:'4px',alignItems:'center',fontSize:'11px'} }, h('input', { type:'checkbox', checked:includeDeleted, onChange:e => onToggleDeleted(e.target.checked) }), t('显示已删除')), h('label', { style:{display:'flex',gap:'4px',alignItems:'center',fontSize:'11px'}, title:t('成功启动 SSH 连接后自动关闭管理器，选择保存在本窗口；重启后仍保留') }, h('input', { type:'checkbox', checked:closeAfterConnect, onChange:e => onToggleCloseAfter(e.target.checked) }), t('连接后关闭'))),
            h('div', { className:'sd-manager-search' }, h('input', { className:'sd-input', type:'search', value:query, placeholder:t('搜索全部连接…'), 'aria-label':t('搜索管理器连接'), onChange:e => setQuery(e.target.value) }), h('button', { className:'sd-btn ghost', onClick:onRefresh, title:t('重新读取本地 SQLite 中的主机、文件夹与凭据状态') }, t('刷新')))),
          h('div', { className:'sd-manager-main' }, h('nav', { className:'sd-tree-pane', 'aria-label':t('按文件夹查看') }, h('button', { className:'sd-row', 'data-selected':String(scope === ''), onClick:() => { setScope(''); setQuery(''); } }, t('全部连接')), activeFolders.map(f => { const depth = Math.max(0, folderPathNames(activeFolders, f.id).length - 1); return h('button', { key:f.id, className:'sd-row', 'data-selected':String(scope === f.id), style:{paddingLeft:(8 + depth * 13) + 'px'}, onClick:() => { setScope(f.id); setQuery(''); } }, h('span', { className:'sd-row-main' }, '▸ ' + f.name)); })),
          h('div', { className:'sd-table-wrap', role:'grid', 'aria-label':t('主机与文件夹表格'), 'aria-rowcount':rows.length + 1, 'aria-colcount':5 }, h('table', { className:'sd-table', style:{width:widths && MANAGER_COLUMNS.reduce((n,[k]) => n + widths[k], 0) + 'px'} }, h('colgroup', null, MANAGER_COLUMNS.map(([k]) => h('col', { key:k, style:widths ? {width:widths[k] + 'px'} : undefined }))), h('thead', null, h('tr', null, MANAGER_COLUMNS.map(([k,label]) => h('th', { key:k, scope:'col', 'aria-sort':sort?.key === k ? (sort.dir === 'asc' ? 'ascending' : 'descending') : 'none' }, h('div', { className:'sd-th-wrap' }, h('button', { type:'button', className:'sd-th-btn', title:t('点击按{0}排序', t(label)), onClick:() => setSort(prev => !prev || prev.key !== k ? { key:k, dir:'asc' } : prev.dir === 'asc' ? { key:k, dir:'desc' } : null) }, t(label) + (sort?.key === k ? (sort.dir === 'asc' ? ' ▲' : ' ▼') : '')), h('span', { className:'sd-col-resizer', role:'separator', tabIndex:-1, 'aria-label':t('调整{0}列宽', t(label)), onPointerDown:e => resize(e,k) })))))), h('tbody', null, rows.length === 0 ? h('tr', null, h('td', { colSpan:5, style:{padding:'28px',textAlign:'center',color:'var(--sd-muted)',whiteSpace:'normal'} }, query ? t('没有匹配「') + query + t('」的连接。筛选只影响当前视图。') : t('这个位置还没有连接或文件夹。使用上方工具栏新建，或切回“全部连接”。'))) : rows.map(row => { const n = row.node; const sel = selected?.kind === row.kind && selected?.id === n.id; const refKey = row.kind + ':' + n.id; const base = { key:refKey, ref:el => { if (el) rowRefs.current[refKey] = el; else delete rowRefs.current[refKey]; }, role:'row', 'aria-selected':sel, 'data-selected':String(sel), 'data-deleted':String(row.deleted), 'data-kind':row.kind, 'data-id':n.id, tabIndex:sel ? 0 : -1, onFocus:() => { if (!sel) setSelected({ kind:row.kind, id:n.id }); if (menu && (menu.kind !== row.kind || menu.id !== n.id)) setMenu(null); }, onClick:() => { if (!sel) setSelected({ kind:row.kind, id:n.id }); }, onContextMenu:e => openMenu(e,row) }; if (row.kind === 'folder') return h('tr', base, h('td', { role:'gridcell' }, h('div', { className:'sd-name-cell', style:{paddingLeft:(row.depth * 16) + 'px'} }, h('button', { type:'button', 'aria-expanded':row.deleted ? undefined : Boolean(expanded[n.id]), onClick:() => { if (!row.deleted) setExpanded(prev => ({ ...prev, [n.id]: !prev[n.id] })); }, onDoubleClick:() => { if (!row.deleted) setExpanded(prev => ({ ...prev, [n.id]: !prev[n.id] })); } }, h('span', null, h('span', { 'aria-hidden':true }, row.deleted ? '▫' : (expanded[n.id] ? '▾ ' : '▸ ')), n.name + (row.deleted ? t('（已删除）') : ''))))), h('td', { role:'gridcell' }, '—'), h('td', { role:'gridcell' }, '—'), h('td', { role:'gridcell' }, '—'), h('td', { role:'gridcell' }, '—')); return h('tr', base, h('td', { role:'gridcell', title:n.name }, h('div', { className:'sd-name-cell', style:{paddingLeft:(row.depth * 16) + 'px'} }, h('span', { 'aria-hidden':true }, row.deleted ? '▫' : '▸'), h('button', { type:'button', onClick:() => { if (!sel) setSelected({ kind:row.kind, id:n.id }); if (!row.deleted) onConnect(n); } }, n.name + (row.deleted ? t('（已删除）') : '')), row.path ? h('span', { className:'sd-search-path', style:{fontSize:'10px',color:'var(--sd-muted)',whiteSpace:'nowrap'} }, t('路径：') + row.path) : null)), h('td', { role:'gridcell', title:n.address }, n.address), h('td', { role:'gridcell' }, String(n.port)), h('td', { role:'gridcell', title:n.username }, n.username), h('td', { role:'gridcell', title:n.note || '' }, n.note || '—')); }))))),
          h('div', { style:{padding:'6px 12px',fontSize:'10px',color:'var(--sd-muted)',borderTop:'1px solid var(--sd-border,#2a4051)'} }, t('单击选中 · Enter 激活 · F2 编辑/重命名 · Delete 删除 · Shift+F10 或右键打开菜单 · Esc 关闭菜单/管理器')),
          menu && menuRow ? h('div', { className:'sd-menu', role:'menu', ref:menuRef, onKeyDown:e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); setMenu(null); setTimeout(() => rowRefs.current[menuRow.kind + ':' + menuRow.node.id]?.focus?.(), 0); } } }, menuItems(menuRow).map((item,i) => h('button', { key:i, type:'button', role:'menuitem', disabled:item.disabled, onClick:() => { setMenu(null); item.action?.(); } }, item.label))) : null));
      }
      // Per-window, in-memory tab state. The Workbench can unmount while the host switches main
      // panels (for example to chat) while backend SSH sessions stay alive. This lives only in
      // this page JS realm: never localStorage/SQLite/BroadcastChannel, so other windows are isolated.
      const initialBlankTab = { key: 'tab-blank-initial', hostId: null, title: '快速连接', status: 'empty', sessionId: null };
      const windowShellState = { tabs: [initialBlankTab], activeTab: initialBlankTab.key, splitTab: null };
      function StorageManagerDialog({ onClose, api, notify }) {
        const dialogRef = useRef(null);
        const priorRef = useRef(null);
        useEffect(() => {
          priorRef.current = document.activeElement;
          const root = dialogRef.current;
          const first = root?.querySelector('button:not(:disabled),select:not(:disabled),input:not(:disabled),textarea:not(:disabled),[tabindex="0"]:not(:disabled)');
          (first || root)?.focus?.();
          const keyDown = event => {
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
            if (event.key !== "Tab") return;
            const node = dialogRef.current; if (!node) return;
            const items = [...node.querySelectorAll('button:not(:disabled),select:not(:disabled),input:not(:disabled),textarea:not(:disabled),a[href],[tabindex="0"]:not(:disabled)')].filter(el => el.offsetParent !== null);
            if (!items.length) { event.preventDefault(); node.focus?.(); return; }
            const firstItem = items[0], lastItem = items[items.length - 1];
            if (event.shiftKey && (document.activeElement === firstItem || !node.contains(document.activeElement))) { event.preventDefault(); lastItem.focus(); }
            else if (!event.shiftKey && (document.activeElement === lastItem || !node.contains(document.activeElement))) { event.preventDefault(); firstItem.focus(); }
          };
          document.addEventListener("keydown", keyDown, true);
          return () => { document.removeEventListener("keydown", keyDown, true); const prior = priorRef.current; try { if (prior && prior.isConnected && typeof prior.focus === "function") prior.focus(); } catch {} };
        }, []);
        return h("div", { className: "sd-overlay sd-storage-overlay", onMouseDown: event => { if (event.target === event.currentTarget) onClose(); } },
          h("div", { className: "sd-dialog sd-storage-dialog", role: "dialog", "aria-modal": "true", "aria-label": t("存储管理"), ref: dialogRef, tabIndex: -1 },
            h("header", { className: "sd-dialog-head" }, h("strong", null, t("存储管理")), h("button", { type: "button", className: "sd-iconbtn", "aria-label": t("关闭存储管理"), title: t("关闭存储管理"), onClick: onClose }, actionIcon('close'))),
            h("div", { className: "sd-dialog-body sd-storage-body" },
              window.__ShellDockExt?.StoragePanel ? h(window.__ShellDockExt.StoragePanel, { h, R: React, api, notify, confirmed: (title, message) => window.confirm(message || title) }) : h("div", { className: "sd-banner error", role: "alert" }, t("存储管理面板尚未加载。"))
            )
          )
        );
      }
      function tabLabel(tab) { return String(tab?.customName || (tab?.status === 'empty' ? t('快速连接') : tab?.title) || t('会话')); }
      function endpoint(tab) {
        if (!tab?.address) return '';
        const address = tab.address.includes(':') && !tab.address.startsWith('[') ? '[' + tab.address + ']' : tab.address;
        return (tab.username ? tab.username + '@' : '') + address + (tab.port && Number(tab.port) !== 22 ? ':' + tab.port : '');
      }
      function commandTargetsFor(tabs) {
        return tabs.filter(tab => tab.status === 'connected' && tab.sessionId && tab.execEnabled === true).map(tab => {
          const paneId = activePaneOf(tab);
          const cache = paneId === 'primary' ? tab.screenCache : tab.paneCaches?.[paneId];
          const ids = paneNodeIds(normalizePaneLayout(tab.paneLayout, 'primary'));
          const terminalId = cache?.channel?.sessionId === tab.sessionId ? cache.channel.terminalId || null : null;
          const blocked = ids.length > 1 && !terminalId;
          const route = ids.length > 1 ? t('分屏 {0}', ids.indexOf(paneId) + 1) : terminalId ? t('交互终端') : t('独立执行通道');
          const detail = endpoint(tab) + ' · ' + route;
          return { sessionId:tab.sessionId, label:tabLabel(tab), detail, paneId, terminalId, blocked };
        });
      }
      // A preview is an exact allowlist, not a request to enumerate sessions again.
      function checkedCommandTargets(tabs, chosen) {
        if (!Array.isArray(chosen) || !chosen.length) return [];
        const current = new Map(commandTargetsFor(tabs).map(target => [target.sessionId, target]));
        return chosen.map(item => {
          const live = current.get(item.sessionId);
          if (!live || live.blocked || live.paneId !== item.paneId || live.terminalId !== item.terminalId) {
            throw new Error(t('执行目标已变化，请重新选择会话。'));
          }
          current.delete(item.sessionId);
          return live;
        });
      }
      function tabPresentation(tab) {
        const status = tab?.status || 'empty';
        if (status === 'connected') return { tone:'connected', label:tab.background ? t('后台已连接') : t('已连接') };
        if (status === 'connecting') return { tone:'connecting', label:t('连接中') };
        if (status === 'failed') return { tone:'failed', label:t('连接失败') };
        if (status === 'disconnected') return { tone:'disconnected', label:t('已断开') };
        return { tone:'empty', label:t('快速连接（空白）') };
      }
      function reorderTabs(tabs, sourceKey, targetKey, edge) {
        if (!sourceKey || sourceKey === targetKey) return tabs;
        const source = tabs.find(tab => tab.key === sourceKey);
        if (!source || !tabs.some(tab => tab.key === targetKey)) return tabs;
        const remainder = tabs.filter(tab => tab.key !== sourceKey);
        const index = remainder.findIndex(tab => tab.key === targetKey);
        const insertAt = index + (edge === 'after' ? 1 : 0);
        return [...remainder.slice(0, insertAt), source, ...remainder.slice(insertAt)];
      }
      const PANE_DIRECTIONS = { left:'左侧', right:'右侧', top:'上方', bottom:'下方' };
      let paneSplitSerial = 0;
      function paneLeaf(id) { return { type:'leaf', id }; }
      function clampPaneRatio(value) { const number = Number(value); return Number.isFinite(number) ? Math.min(0.95, Math.max(0.05, number)) : 0.5; }
      function normalizePaneLayout(node, fallbackId = 'primary') {
        if (!node || typeof node !== 'object') return paneLeaf(fallbackId);
        if (node.type === 'leaf') return paneLeaf(typeof node.id === 'string' && node.id ? node.id : fallbackId);
        if (node.type === 'split' && (node.dir === 'row' || node.dir === 'col') && node.a && node.b) {
          const a = normalizePaneLayout(node.a, fallbackId); const b = normalizePaneLayout(node.b, 'secondary');
          return { type:'split', id: typeof node.id === 'string' && node.id ? node.id : 'split-' + paneNodeIds(a).join('-') + '-' + paneNodeIds(b).join('-'), dir:node.dir, ratio:clampPaneRatio(node.ratio), a, b };
        }
        return paneLeaf(fallbackId);
      }
      function paneNodeIds(node, out = []) {
        if (!node) return out;
        if (node.type === 'leaf') { if (!out.includes(node.id)) out.push(node.id); return out; }
        if (node.type === 'split') { paneNodeIds(node.a, out); paneNodeIds(node.b, out); }
        return out;
      }
      function countPaneLeaves(node) { if (!node) return 1; if (node.type === 'leaf') return 1; return countPaneLeaves(node.a) + countPaneLeaves(node.b); }
      function activePaneOf(tab) { const ids = paneNodeIds(normalizePaneLayout(tab && tab.paneLayout, 'primary')); return tab && ids.includes(tab.activePaneId) ? tab.activePaneId : ids[0]; }
      function splitPaneLayout(node, targetId, newId, dir = 'row', ratio = 0.5, before = false) {
        const layout = normalizePaneLayout(node, 'primary');
        if (layout.type === 'leaf') {
          if (layout.id !== targetId) return layout;
          paneSplitSerial += 1;
          return { type:'split', id:'split-' + targetId + '-' + newId + '-' + Date.now().toString(36) + '-' + paneSplitSerial.toString(36), dir:dir === 'col' ? 'col' : 'row', ratio:clampPaneRatio(ratio), a:paneLeaf(before ? newId : targetId), b:paneLeaf(before ? targetId : newId) };
        }
        if (paneNodeIds(layout.a).includes(targetId)) return { ...layout, a:splitPaneLayout(layout.a, targetId, newId, dir, ratio, before) };
        if (paneNodeIds(layout.b).includes(targetId)) return { ...layout, b:splitPaneLayout(layout.b, targetId, newId, dir, ratio, before) };
        return layout;
      }
      function removePaneLeaf(node, id) {
        if (!node) return null;
        if (node.type === 'leaf') return node.id === id ? null : node;
        const a = removePaneLeaf(node.a, id); const b = removePaneLeaf(node.b, id);
        if (!a && !b) return null; if (!a) return b; if (!b) return a; return { ...node, a, b };
      }
      function updateSplitLayout(node, splitId, updater) {
        if (!node) return node;
        if (node.type === 'leaf') return node;
        if (node.id === splitId) return updater(node);
        return { ...node, a:updateSplitLayout(node.a, splitId, updater), b:updateSplitLayout(node.b, splitId, updater) };
      }
      function equalizePaneLayout(node) {
        if (!node || node.type === 'leaf') return node;
        return { ...node, ratio:0.5, a:equalizePaneLayout(node.a), b:equalizePaneLayout(node.b) };
      }
      function movePaneLayout(node, sourceId, targetId, side) {
        if (!node || sourceId === targetId) return node;
        const ids = paneNodeIds(node); if (!ids.includes(sourceId) || !ids.includes(targetId)) return node;
        const stripped = removePaneLeaf(node, sourceId); if (!stripped || !paneNodeIds(stripped).includes(targetId)) return node;
        const dir = side === 'left' || side === 'right' ? 'row' : 'col'; const before = side === 'left' || side === 'top';
        return splitPaneLayout(stripped, targetId, sourceId, dir, 0.5, before);
      }
      function paneMinimumExtent(node, dir) {
        const own = dir === 'row' ? 120 : 60;
        if (!node || node.type === 'leaf') return own;
        if ((dir === 'row' && node.dir === 'row') || (dir === 'col' && node.dir === 'col')) return paneMinimumExtent(node.a, dir) + paneMinimumExtent(node.b, dir) + 6;
        return Math.max(paneMinimumExtent(node.a, dir), paneMinimumExtent(node.b, dir));
      }
      function nearestPaneInDirection(rects, currentId, direction) {
        const current = rects.find(item => item.id === currentId); if (!current) return null;
        const cx = current.left + current.width / 2; const cy = current.top + current.height / 2;
        let best = null; let bestScore = Infinity;
        for (const item of rects) {
          if (item.id === currentId) continue;
          const x = item.left + item.width / 2; const y = item.top + item.height / 2; let primary; let secondary;
          if (direction === 'left') { if (x >= cx - 2) continue; primary = cx - x; secondary = Math.abs(y - cy); }
          else if (direction === 'right') { if (x <= cx + 2) continue; primary = x - cx; secondary = Math.abs(y - cy); }
          else if (direction === 'up') { if (y >= cy - 2) continue; primary = cy - y; secondary = Math.abs(x - cx); }
          else { if (y <= cy + 2) continue; primary = y - cy; secondary = Math.abs(x - cx); }
          const score = primary + secondary * 2;
          if (score < bestScore) { bestScore = score; best = item.id; }
        }
        return best;
      }
      function PaneWorkspace({ h, R, tab, api, settings, notify, commandInsert, maximize, actions }) {
        const layout = normalizePaneLayout(tab.paneLayout, 'primary'); const ids = paneNodeIds(layout);
        const activeId = ids.includes(tab.activePaneId) ? tab.activePaneId : ids[0];
        const label = tabLabel(tab);
        const [drag, setDrag] = R.useState(null); const dragRef = R.useRef(null);
        R.useEffect(() => () => { try { dragRef.current?.cleanup?.(); } catch {} }, []);
        const cacheFor = paneId => {
          if (paneId === 'primary') { if (!tab.screenCache) tab.screenCache = {}; return tab.screenCache; }
          if (!tab.paneCaches) tab.paneCaches = {};
          if (!tab.paneCaches[paneId]) tab.paneCaches[paneId] = {};
          return tab.paneCaches[paneId];
        };
        const startResize = (event, node) => {
          if (event.button !== undefined && event.button !== 0) return;
          event.preventDefault(); event.stopPropagation();
          const host = event.currentTarget.parentElement; if (!host) return;
          const rect = host.getBoundingClientRect(); const dir = node.dir; const total = dir === 'row' ? rect.width : rect.height; if (!(total > 0)) return;
          const startPos = dir === 'row' ? event.clientX : event.clientY; const startRatio = clampPaneRatio(node.ratio);
          const minA = paneMinimumExtent(node.a, dir); const minB = paneMinimumExtent(node.b, dir);
          const minRatio = Math.min(0.5, Math.max(0.02, minA / total)); const maxRatio = Math.max(0.5, Math.min(0.98, 1 - minB / total));
          const move = ev => { const delta = (dir === 'row' ? ev.clientX : ev.clientY) - startPos; const raw = startRatio + delta / total; actions.setRatio(tab.key, node.id, Math.max(minRatio, Math.min(maxRatio, raw))); };
          const finish = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', finish); window.removeEventListener('pointercancel', finish); };
          window.addEventListener('pointermove', move); window.addEventListener('pointerup', finish); window.addEventListener('pointercancel', finish);
        };
        const startMove = (event, paneId) => {
          if (event.button !== undefined && event.button !== 0) return;
          event.preventDefault(); event.stopPropagation();
          const state = { sourceId:paneId, x:event.clientX, y:event.clientY, x0:event.clientX, y0:event.clientY, target:null, cleanup:null };
          const cleanup = () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', cancel); window.removeEventListener('keydown', key, true); state.cleanup = null; if (dragRef.current === state) dragRef.current = null; };
          const cancel = () => { cleanup(); setDrag(null); };
          const key = ev => { if (ev.key === 'Escape') { ev.preventDefault(); ev.stopPropagation(); cancel(); } };
          const move = ev => {
            const el = document.elementFromPoint(ev.clientX, ev.clientY); const paneEl = el && el.closest ? el.closest('[data-pane-id]') : null; let target = null;
            if (paneEl) { const tid = paneEl.getAttribute('data-pane-id'); if (tid && tid !== paneId) { const rect = paneEl.getBoundingClientRect(); const dx = (ev.clientX - (rect.left + rect.width / 2)) / Math.max(1, rect.width); const dy = (ev.clientY - (rect.top + rect.height / 2)) / Math.max(1, rect.height); const horizontal = Math.abs(dx) >= Math.abs(dy); const side = horizontal ? (dx < 0 ? 'left' : 'right') : (dy < 0 ? 'top' : 'bottom'); target = { paneId:tid, side }; } }
            state.target = target; state.x = ev.clientX; state.y = ev.clientY; setDrag({ sourceId:paneId, x:ev.clientX, y:ev.clientY, target });
          };
          const up = () => { const target = state.target; cleanup(); setDrag(null); if (target && target.paneId !== paneId) actions.movePane(tab.key, paneId, target.paneId, target.side); };
          state.cleanup = cleanup; dragRef.current = state;
          setDrag({ sourceId:paneId, x:event.clientX, y:event.clientY, target:null });
          window.addEventListener('pointermove', move); window.addEventListener('pointerup', up); window.addEventListener('pointercancel', cancel); window.addEventListener('keydown', key, true);
        };
        const renderPane = (paneId, grow) => {
          const cache = cacheFor(paneId); const focused = paneId === activeId; const index = ids.indexOf(paneId) + 1; const paneSession = { ...tab, screenCache:cache, paneId };
          return h('div', { key:paneId, className:'sd-pane' + (focused ? ' sd-pane-focused' : ''), 'data-pane-id':paneId, 'data-focused':String(focused), 'data-max-hidden': maximize && !focused ? 'true' : undefined, role:'group', 'aria-label':t('分屏 ') + index + ' · ' + label + (focused ? t(' · 焦点') : ''), style:{ flex:grow + ' 1 0%' }, onPointerDownCapture:() => { if (!focused) actions.focusPane(tab.key, paneId); } },
            h('div', { className:'sd-pane-head' },
              h('span', { className:'sd-pane-drag-handle', 'data-pane-drag':paneId, title:t('拖动到另一分屏的左/右/上/下方重排'), role:'button', 'aria-label':t('拖动分屏 ') + (index) + t(' 重新排列'), tabIndex:-1, onPointerDown:ev => startMove(ev, paneId) }, '⋮⋮'),
              h('span', { className:'sd-pane-label' }, t('分屏 ') + index + (focused ? t(' · 焦点') : '')),
              h('span', { className:'sd-pane-head-spacer' }),
              h('button', { type:'button', className:'sd-iconbtn', 'data-pane-action':'split-right', 'aria-label':t('向右拆分分屏'), title:t('向右拆分分屏'), disabled:tab.status !== 'connected' || !tab.sessionId, onClick:() => actions.splitPane(tab.key, paneId, 'row') }, actionIcon('splitRight')),
              h('button', { type:'button', className:'sd-iconbtn', 'data-pane-action':'split-down', 'aria-label':t('向下拆分分屏'), title:t('向下拆分分屏'), disabled:tab.status !== 'connected' || !tab.sessionId, onClick:() => actions.splitPane(tab.key, paneId, 'col') }, actionIcon('splitDown')),
              ids.length > 1 ? h('button', { type:'button', className:'sd-iconbtn', 'data-pane-action':'maximize', 'aria-pressed':Boolean(maximize), 'aria-label':maximize ? t('还原分屏') : t('放大当前分屏'), title:maximize ? t('还原分屏布局') : t('放大当前分屏'), onClick:() => actions.toggleMax(tab.key) }, actionIcon(maximize ? 'restore' : 'maximize')) : null,
              ids.length > 1 ? h('button', { type:'button', className:'sd-iconbtn', 'data-pane-action':'equalize', 'aria-label':t('平均分配所有分屏'), title:t('平均分配所有分屏'), onClick:() => actions.equalize(tab.key) }, actionIcon('equalize')) : null,
              h('button', { type:'button', className:'sd-iconbtn', 'data-pane-action':'close-pane', 'aria-label':ids.length > 1 ? t('关闭当前分屏') : t('关闭会话'), title:ids.length > 1 ? t('关闭当前分屏') : t('关闭会话'), onClick:() => actions.closePane(tab.key, paneId) }, actionIcon('close'))
            ),
            h('div', { className:'sd-pane-body' },
              h(window.__ShellDockExt.TerminalPanel, { key:tab.sessionId + '|' + paneId, h, R, api, activeSession:paneSession, screenCache:cache, paneId, commandIdSuffix:paneId === 'primary' ? '' : paneId, settings, notify, onReconnect:tab.hostId ? actions.reconnect : null, commandInsert:tab.key === commandInsert?.key && (commandInsert.paneId || 'primary') === paneId ? commandInsert : null, onShellExit:info => actions.shellExit(tab.key, paneId, info), onCwd:path => actions.paneCwd(tab.key, paneId, path), onTerminalReady:info => actions.paneReady(tab.key, paneId, info) })
            ),
            drag && drag.target && drag.target.paneId === paneId ? h('div', { className:'sd-pane-drop sd-pane-drop-' + drag.target.side, 'data-pane-drop':drag.target.side, 'aria-hidden':true }, h('span', null, t('放到此处 · ') + t(PANE_DIRECTIONS[drag.target.side]))) : null
          );
        };
        const renderLayout = (node, grow) => {
          if (!node || node.type === 'leaf') return renderPane(node ? node.id : 'primary', grow);
          const ratio = clampPaneRatio(node.ratio);
          // Maximizing keeps every pane mounted (its shell stream must stay alive);
          // hidden panes are removed from layout with CSS instead of being unmounted.
          const hidden = Boolean(maximize && !paneNodeIds(node).includes(activeId));
          return h('div', { key:node.id, className:'sd-pane-split sd-pane-split-' + node.dir, 'data-split-id':node.id, 'data-split-dir':node.dir, 'data-max-hidden': hidden ? 'true' : undefined, style:{ flex:grow + ' 1 0%', display:'flex', flexDirection:node.dir === 'row' ? 'row' : 'column', minWidth:0, minHeight:0, overflow:'hidden' } },
            renderLayout(node.a, ratio),
            h('div', { key:'divider', className:'sd-pane-divider sd-pane-divider-' + node.dir, 'data-max-hidden': maximize ? 'true' : undefined, role:'separator', tabIndex:0, 'aria-orientation':node.dir === 'row' ? 'vertical' : 'horizontal', 'aria-label':t('调整分屏大小'), 'aria-valuenow':String(Math.round(ratio * 100)), 'aria-valuemin':'5', 'aria-valuemax':'95', 'data-pane-divider':node.id, title:t('拖动调整分屏大小，双击平分'), onPointerDown:ev => startResize(ev, node), onDoubleClick:ev => { ev.preventDefault(); ev.stopPropagation(); actions.setRatio(tab.key, node.id, 0.5); }, onKeyDown:ev => { if (ev.key === 'Enter') { ev.preventDefault(); actions.setRatio(tab.key, node.id, 0.5); return; } const step = ev.shiftKey ? 0.1 : 0.03; const delta = ev.key === 'ArrowLeft' || ev.key === 'ArrowUp' ? -step : ev.key === 'ArrowRight' || ev.key === 'ArrowDown' ? step : 0; if (!delta) return; ev.preventDefault(); ev.stopPropagation(); actions.setRatio(tab.key, node.id, clampPaneRatio(ratio + delta)); } }),
            renderLayout(node.b, 1 - ratio)
          );
        };
        const target = drag && drag.target ? drag.target : null; const targetIndex = target ? ids.indexOf(target.paneId) + 1 : 0;
        return h('div', { className:'sd-pane-workspace' + (maximize ? ' sd-pane-maximized' : ''), 'data-pane-count':ids.length, 'data-focused-pane':activeId },
          renderLayout(layout, 1),
          drag ? h('div', { className:'sd-pane-drag-preview', role:'status', 'data-drag-preview':target ? target.side : 'none', style:{ left:(drag.x + 14) + 'px', top:(drag.y + 14) + 'px' } }, target ? t('移到分屏 ') + targetIndex + ' ' + t(PANE_DIRECTIONS[target.side]) + t('侧') : t('拖到另一分屏边缘（上/下/左/右）')) : null
        );
      }
      function SessionTabs({ tabs, attention, activeTab, splitTab, activeSession, onSelect, onClose, onToggleSplit, onReorder, onOpenMenu, onOpenBlankMenu, onRename, onRestoreName, renameRequest }) {
        const listRef = React.useRef(null);
        const dragKeyRef = React.useRef(null); const dropRef = React.useRef(null); const edgeRef = React.useRef(0); const rafRef = React.useRef(0);
        const [draggingKey, setDraggingKey] = React.useState(null); const [drop, setDrop] = React.useState(null);
        const [renaming, setRenaming] = React.useState(null); const renameInputRef = React.useRef(null); const renameSettled = React.useRef(false);
        const order = tabs.map(tab => tab.key).join('|');
        React.useLayoutEffect(() => {
          const list = listRef.current;
          const row = list?.querySelector('.sd-tab-selected');
          if (!row) return;
          const update = () => {
            list.style.setProperty('--sd-current-y', row.offsetTop + 'px');
            list.style.setProperty('--sd-current-h', row.offsetHeight + 'px');
          };
          update();
          if (typeof ResizeObserver === 'undefined') return;
          const observer = new ResizeObserver(update);
          list.querySelectorAll('.sd-session-tab').forEach(el => observer.observe(el));
          return () => observer.disconnect();
        }, [activeTab, order]);
        const stopAutoScroll = () => { edgeRef.current = 0; if (rafRef.current && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafRef.current); rafRef.current = 0; };
        const clearDrag = () => { stopAutoScroll(); dragKeyRef.current = null; dropRef.current = null; edgeRef.current = 0; setDraggingKey(null); setDrop(null); try { listRef.current?.classList.remove('sd-tab-auto-scrolling'); } catch {} };
        const beginRename = tab => { if (!tab || tab.status === 'empty') return; renameSettled.current = false; setRenaming({ key: tab.key, draft: tabLabel(tab) }); };
        React.useEffect(() => { if (!renaming) return; const el = renameInputRef.current; if (!el) return; try { el.focus(); el.select(); } catch {} }, [renaming?.key]);
        React.useEffect(() => { if (renameRequest?.key) beginRename(tabs.find(tab => tab.key === renameRequest.key)); }, [renameRequest?.nonce]);
        const finishRename = keep => { if (!renaming || renameSettled.current) return; renameSettled.current = true; const tab = tabs.find(item => item.key === renaming.key); const value = String(renaming.draft ?? '').replace(/[\r\n]+/g, ' ').trim(); setRenaming(null); if (!tab || !keep) return; if (!value || value === String(tab.title || '')) { if (tab.customName) onRestoreName(tab); return; } onRename(tab, value); };
        const autoScroll = () => {
          const el = listRef.current; const direction = edgeRef.current;
          if (!el || !direction) { rafRef.current = 0; return; }
          const max = Math.max(0, el.scrollHeight - el.clientHeight); const previous = el.scrollTop;
          el.scrollTop = Math.max(0, Math.min(max, previous + direction * 12));
          if (el.scrollTop === previous || el.scrollTop <= 0 || el.scrollTop >= max) { edgeRef.current = 0; rafRef.current = 0; try { el.classList.remove('sd-tab-auto-scrolling'); } catch {} return; }
          rafRef.current = window.requestAnimationFrame(autoScroll);
        };
        React.useEffect(() => () => { if (rafRef.current && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafRef.current); }, []);
        React.useLayoutEffect(() => {
          const list = listRef.current; const selected = list?.querySelector('.sd-session-tab[data-selected=true]');
          if (!selected) return;
          const reveal = () => {
            const top = selected.offsetTop; const bottom = top + selected.offsetHeight;
            if (top < list.scrollTop) list.scrollTop = top - 3;
            else if (bottom > list.scrollTop + list.clientHeight) list.scrollTop = bottom - list.clientHeight + 3;
          };
          reveal();
          if (typeof ResizeObserver === 'undefined') return;
          const observer = new ResizeObserver(reveal); observer.observe(list);
          return () => observer.disconnect();
        }, [activeTab, order]);
        const beginDrag = (event, tab) => {
          dragKeyRef.current = tab.key; dropRef.current = null; edgeRef.current = 0; setDraggingKey(tab.key); setDrop(null);
          try { event.dataTransfer.effectAllowed = 'move'; event.dataTransfer.setData('text/plain', tab.key); } catch {}
        };
        const dragOverRow = (event, tab) => {
          if (!dragKeyRef.current) return;
          event.preventDefault(); try { event.dataTransfer.dropEffect = 'move'; } catch {}
          const list = listRef.current;
          if (list) { const box = list.getBoundingClientRect(); const direction = event.clientY < box.top + 32 ? -1 : event.clientY > box.bottom - 32 ? 1 : 0; edgeRef.current = direction; if (direction) { list.classList.add('sd-tab-auto-scrolling'); if (!rafRef.current && typeof window.requestAnimationFrame === 'function') rafRef.current = window.requestAnimationFrame(autoScroll); } else { if (rafRef.current && typeof window.cancelAnimationFrame === 'function') window.cancelAnimationFrame(rafRef.current); rafRef.current = 0; list.classList.remove('sd-tab-auto-scrolling'); } }
          if (tab.key === dragKeyRef.current) { dropRef.current = null; setDrop(null); try { event.dataTransfer.dropEffect = 'none'; } catch {} return; }
          const rect = event.currentTarget.getBoundingClientRect(); const edge = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after';
          if (dropRef.current?.key !== tab.key || dropRef.current?.edge !== edge) { const nextDrop = { key:tab.key, edge }; dropRef.current = nextDrop; setDrop(nextDrop); }
        };
        const dropOnRow = (event, tab) => {
          event.preventDefault(); event.stopPropagation(); const source = dragKeyRef.current || ''; const rect = event.currentTarget.getBoundingClientRect(); const edge = event.clientY < rect.top + rect.height / 2 ? 'before' : 'after'; const target = source && tab.key !== source ? { key:tab.key, edge } : null;
          if (source && target) onReorder(source, target.key, target.edge);
          clearDrag();
        };
        return h('div', { ref:listRef, onDragLeave:e => { if (!e.currentTarget.contains(e.relatedTarget)) { stopAutoScroll(); setDrop(null); dropRef.current = null; } }, onContextMenu:event => { if (event.target.closest('.sd-session-tab') || renaming) return; event.preventDefault(); onOpenBlankMenu?.({ x:event.clientX, y:event.clientY }); }, className:'sd-list sd-tabs-list', role:'tablist', 'aria-label':t('本窗口会话标签'), 'aria-orientation':'vertical' }, [tabs.map(tab => {
          const presentation = tabPresentation(tab); const label = tabLabel(tab); const selected = tab.key === activeTab; const dropClass = drop?.key === tab.key ? ' sd-drop-' + drop.edge : '';
          const closeLabel = tab.status === 'connected' && countPaneLeaves(tab.paneLayout) > 1 ? t('关闭当前分屏') : t('关闭会话标签');
          const context = (x, y, trigger) => { if (tab.status === 'empty') return; onOpenMenu(tab, { x, y }, trigger); };
          return h('div', { key:tab.key, className:'sd-session-tab sd-session-row sd-tab-status-' + presentation.tone + (selected ? ' sd-tab-selected' : '') + (draggingKey === tab.key ? ' sd-tab-dragging' : '') + dropClass, 'data-tab-key':tab.key, 'data-tab-status':tab.status, 'data-selected':String(selected), draggable:renaming?.key !== tab.key, onDragStart:event => { if (renaming) { event.preventDefault(); return; } beginDrag(event, tab); }, onDragOver:event => { if (!renaming) dragOverRow(event, tab); }, onDrop:event => { if (!renaming) dropOnRow(event, tab); }, onDragEnd:clearDrag, onContextMenu:event => { if (tab.status === 'empty' || renaming) return; event.preventDefault(); context(event.clientX, event.clientY, event.currentTarget.querySelector('[role=tab]')); }, onKeyDown:event => { if (renaming || (event.target && event.target.closest && event.target.closest('.sd-tab-rename-input'))) return; if (event.key === 'F2' && tab.status !== 'empty') { event.preventDefault(); event.stopPropagation(); beginRename(tab); return; } if (((event.shiftKey && event.key === 'F10') || event.key === 'ContextMenu') && tab.status !== 'empty') { event.preventDefault(); const trigger = event.currentTarget.querySelector('[role=tab]'); const box = trigger.getBoundingClientRect(); context(box.left + 28, box.bottom, trigger); } } },
            h('span', { className:'sd-drag-handle', 'aria-hidden':true, title:t('拖动排序') }, '⋮⋮'),
            renaming?.key === tab.key ? h('input', { key:'rename', ref:renameInputRef, className:'sd-input sd-tab-rename-input', type:'text', value:renaming.draft, maxLength:120, spellCheck:false, autoComplete:'off', 'aria-label':t('重命名会话 ') + label, 'data-tab-rename':tab.key, onClick:event => event.stopPropagation(), onDoubleClick:event => event.stopPropagation(), onChange:event => { const value = event.target.value.replace(/[\r\n]+/g, ''); setRenaming(prev => prev ? { ...prev, draft:value } : prev); }, onKeyDown:event => { event.stopPropagation(); if (event.nativeEvent?.isComposing || event.keyCode === 229) return; if (event.key === 'Enter') { event.preventDefault(); finishRename(true); } else if (event.key === 'Escape') { event.preventDefault(); finishRename(false); } }, onBlur:() => finishRename(false) }) :
            h('button', { type:'button', role:'tab', 'aria-selected':selected, className:'sd-session-tab-main', 'aria-label':tab.status === 'empty' ? presentation.label : label + ' · ' + presentation.label + (tab.unread ? t('，未读') : ''), title:tab.status === 'failed' ? (hostMessage(tab.rawError) || tab.error || t('连接失败，可右键重新连接')) : tab.status === 'disconnected' ? t('连接已断开，可右键重新连接') : [label, endpoint(tab), presentation.label].filter(Boolean).join(' · '), onClick:() => onSelect(tab) },
              h('span', { className:'sd-state-dot sd-state-' + presentation.tone, 'data-tab-dot':tab.status, 'aria-hidden':'true' }),
              tab.status !== 'empty' && h('span', { className:'sd-tab-identity' }, h('span', { className:'sd-tab-label' }, label), endpoint(tab) && h('bdi', { className:'sd-tab-endpoint', dir:'ltr' }, endpoint(tab))),
              h('span', { className:'sd-state-label' + (tab.status === 'connected' ? ' sd-sr-only' : '') }, presentation.label),
              tab.status !== 'empty' && tab.paneLayout && countPaneLeaves(tab.paneLayout) > 1 ? h('span', { className:'sd-pane-count', 'data-pane-count':countPaneLeaves(tab.paneLayout), title:t('终端分屏数 ') + countPaneLeaves(tab.paneLayout), 'aria-label':t('分屏数 ') + countPaneLeaves(tab.paneLayout) }, '▦ ' + countPaneLeaves(tab.paneLayout)) : null,
              attention.has(tab.sessionId) && h('span', { className:'sd-attention', title:t('外部编辑需要处理') }, '!'),
              tab.unread ? h('span', { className:'sd-unread', title:tab.status === 'connected' ? t('后台新标签，未读，已完成连接') : t('后台新标签，未读，正在连接'), 'aria-label':(tab.status === 'connected' ? t('后台新标签，未读，已完成连接') : t('后台新标签，未读，正在连接')) }, '●') : null),
            tab.key !== activeTab && tab.status === 'connected' && activeSession?.status === 'connected' ? h('button', { type:'button', className:'sd-iconbtn sd-tab-split', title:splitTab === tab.key ? t('取消与当前终端分屏') : t('与当前终端分屏对比'), 'aria-label':(splitTab === tab.key ? t('取消与当前终端分屏 ') : t('与当前终端分屏对比 ')) + label, 'aria-pressed':splitTab === tab.key, style:splitTab === tab.key ? { color:'var(--sd-accent)', borderColor:'var(--sd-accent)' } : null, onClick:() => onToggleSplit(tab) }, actionIcon('compare')) : null,
            h('button', { type:'button', className:'sd-iconbtn sd-tab-close', title:closeLabel, 'aria-label':closeLabel + ' ' + label, onClick:() => onClose(tab) }, actionIcon('close'))
          );
        }), h('div', { key:'sd-tabs-blank', className:'sd-tabs-blank', 'aria-hidden':true })]);
      }
      function SessionBlankMenu({ menu, onClose, onCloseAll, total }) {
        const menuRef = React.useRef(null);
        React.useEffect(() => {
          const onPointer = event => { if (!menuRef.current?.contains(event.target)) onClose(); };
          const onKey = event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(); return; }
            const items = Array.from(menuRef.current?.querySelectorAll('button[role=menuitem]:not([disabled])') || []); if (!items.length) return; const at = items.indexOf(document.activeElement);
            let next = -1; if (event.key === 'ArrowDown') next = (at + 1 + items.length) % items.length; else if (event.key === 'ArrowUp') next = (at - 1 + items.length) % items.length; else if (event.key === 'Home') next = 0; else if (event.key === 'End') next = items.length - 1;
            if (next >= 0) { event.preventDefault(); event.stopPropagation(); items[next].focus(); }
          };
          document.addEventListener('mousedown', onPointer, true); document.addEventListener('keydown', onKey, true);
          try { menuRef.current?.querySelector('button[role=menuitem]:not([disabled])')?.focus(); } catch {}
          return () => { document.removeEventListener('mousedown', onPointer, true); document.removeEventListener('keydown', onKey, true); };
        }, [menu.x, menu.y]);
        const x = Math.max(6, Math.min(menu.x, (window.innerWidth || 1024) - 200)); const y = Math.max(6, Math.min(menu.y, (window.innerHeight || 768) - 90));
        return h('div', { ref:menuRef, className:'sd-tab-menu', role:'menu', 'aria-label':t('会话列表空白区操作'), 'data-tab-menu':'blank', style:{ position:'fixed', left:x + 'px', top:y + 'px', zIndex:10120 } },
          h('button', { type:'button', role:'menuitem', 'aria-label':t('关闭全部'), 'data-menu-action':'close-all', onClick:() => { onClose(); onCloseAll(); } }, t('关闭全部') + (total > 0 ? t('（') + total + t('）') : '')));
      }
      function SessionContextMenu({ menu, tab, canConnect, onClose, onReconnect, onCopy, onDisconnect, onRename, onRestoreName, onRemove }) {
        const menuRef = React.useRef(null);
        React.useEffect(() => {
          const onPointer = event => { if (!menuRef.current?.contains(event.target)) onClose(false); };
          const onKey = event => {
            if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onClose(true); return; }
            const items = Array.from(menuRef.current?.querySelectorAll('button[role=menuitem]:not([disabled])') || []); if (!items.length) return; const at = items.indexOf(document.activeElement);
            let next = -1; if (event.key === 'ArrowDown') next = (at + 1 + items.length) % items.length; else if (event.key === 'ArrowUp') next = (at - 1 + items.length) % items.length; else if (event.key === 'Home') next = 0; else if (event.key === 'End') next = items.length - 1;
            if (next >= 0) { event.preventDefault(); event.stopPropagation(); items[next].focus(); }
          };
          document.addEventListener('mousedown', onPointer, true); document.addEventListener('keydown', onKey, true);
          const first = menuRef.current?.querySelector('button[role=menuitem]:not([disabled])'); try { first?.focus(); } catch {}
          return () => { document.removeEventListener('mousedown', onPointer, true); document.removeEventListener('keydown', onKey, true); };
        }, [menu.tabKey]);
        const x = Math.max(6, Math.min(menu.x, (window.innerWidth || 1024) - 224)); const y = Math.max(6, Math.min(menu.y, (window.innerHeight || 768) - 280));
        const item = (action, text, enabled, why, handler) => h('button', { key:action, type:'button', role:'menuitem', 'aria-label':text, 'data-menu-action':action, disabled:!enabled, title:enabled ? undefined : why, onClick:() => { onClose(false); handler(tab); } }, text);
        const reconnectable = tab.status !== 'connecting' && canConnect;
        return h('div', { ref:menuRef, className:'sd-tab-menu', role:'menu', 'aria-label':t('会话标签操作：') + tabLabel(tab), 'data-tab-menu':tab.key, style:{ position:'fixed', left:x + 'px', top:y + 'px', zIndex:10120 } },
          item('reconnect', t('重新连接'), reconnectable, tab.status === 'connecting' ? t('正在建立连接') : t('缺少主机配置，无法重新连接'), onReconnect),
          item('copy', t('复制会话'), canConnect, t('缺少主机配置，无法复制会话'), onCopy),
          item('move-new', t('移到新窗口'), false, t('当前宿主不支持移动会话'), () => {}),
          item('move-window', t('移到窗口'), false, t('没有可用的目标窗口'), () => {}),
          item('disconnect', t('断开'), tab.status === 'connected' && Boolean(tab.sessionId), t('当前没有可断开的已连接会话'), onDisconnect),
          item('rename', t('重命名'), true, '', onRename),
          item('restore-name', t('恢复原名'), true, '', onRestoreName),
          item('close', t('关闭'), true, '', onRemove)
        );
      }
      function PanelContextMenu({ menu, layout, dockPresent, maximized, onMove, onClose, onToggleCollapsed, onToggleHide, onMaximize, onOpenLayout }) {
        const menuRef = React.useRef(null);
        React.useEffect(() => {
          const onPointer = event => { if (!menuRef.current?.contains(event.target)) onClose(); };
          const onKey = event => {
            if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); onClose(); return; }
            const items = Array.from(menuRef.current?.querySelectorAll("button[role=menuitem]:not([disabled])") || []); if (!items.length) return; const at = items.indexOf(document.activeElement);
            let next = -1; if (event.key === "ArrowDown") next = (at + 1 + items.length) % items.length; else if (event.key === "ArrowUp") next = (at - 1 + items.length) % items.length; else if (event.key === "Home") next = 0; else if (event.key === "End") next = items.length - 1;
            if (next >= 0) { event.preventDefault(); event.stopPropagation(); items[next].focus(); }
          };
          document.addEventListener("mousedown", onPointer, true); document.addEventListener("keydown", onKey, true);
          const first = menuRef.current?.querySelector("button[role=menuitem]:not([disabled])"); try { first?.focus?.({ preventScroll: true }); } catch {}
          return () => { document.removeEventListener("mousedown", onPointer, true); document.removeEventListener("keydown", onKey, true); };
        }, [menu.block, menu.x, menu.y]);
        const x = Math.max(6, Math.min(menu.x, (window.innerWidth || 1024) - 244)); const y = Math.max(6, Math.min(menu.y, (window.innerHeight || 768) - 360));
        const block = menu.block; const current = layout.slots[block]; const legal = BLOCK_SLOTS[block] || [];
        const item = (key, action, text, enabled, why, handler, extra = {}) => h("button", { key, type: "button", role: "menuitem", "data-menu-action": action, disabled: !enabled, title: enabled ? undefined : why, ...extra, onClick: () => { onClose(); handler(); } }, text);
        return h("div", { ref: menuRef, className: "sd-tab-menu sd-panel-menu", role: "menu", "aria-label": t(BLOCK_LABELS[block]) + t("面板操作"), "data-panel-menu": block, style: { position: "fixed", left: x + "px", top: y + "px", zIndex: 10130 } },
          h("div", { className: "sd-menu-caption", role: "presentation" }, t(BLOCK_LABELS[block]) + t(" · 移到")),
          SLOT_IDS.map(slot => item("slot-" + slot, "move-" + slot, t("移到") + t(SLOT_LABELS[slot]) + (slot === current ? t("（当前位置）") : ""), legal.includes(slot) && slot !== current && moveBlock(layout, block, slot).ok, !legal.includes(slot) ? t("这个面板不能放在此处") : slot === current ? t("已在这个位置") : t("目标位置无法交换或没有可接纳的可用空位"), () => onMove(slot), { "data-move-target": slot, "aria-current": slot === current ? "true" : undefined })),
          h("div", { className: "sd-menu-sep", role: "separator" }),
          block === "tools" ? item("collapse", "collapse-tools", layout.toolsCollapsed ? t("展开工具面板") : t("收起工具面板"), !maximized, t("放大或全屏时不能收起面板"), onToggleCollapsed, { "data-menu-action": "collapse-tools" }) : null,
          (block === "tools" && (current === "rt" || current === "rb")) || dockPresent ? item("hide", "hide-dock", layout.dockHidden ? t("显示右侧栏") : t("隐藏右侧栏"), dockPresent && !maximized, t("右侧栏当前没有停靠内容"), onToggleHide, { "data-menu-action": "hide-dock" }) : null,
          block === "tools" ? item("max", "maximize", maximized ? t("还原面板") : t("放大面板"), true, "", onMaximize, { "data-menu-action": "maximize" }) : null,
          item("layout", "open-layout", t("布局与尺寸…"), true, "", onOpenLayout, { "data-menu-action": "open-layout" })
        );
      }
      function PresetMap({ slots }) {
        const bottom = slots.tools === "bottom";
        const right = bottom && slots.monitor !== "rt" ? 60 : 45;
        const rect = (key, x, y, width, height, opacity) => h("rect", { key, x, y, width, height, rx:1.5, fill:"currentColor", opacity });
        const blocks = [rect("term", 16, 1, right-17, bottom ? 18 : 30, .85)];
        for (const [block, slot] of Object.entries(slots)) {
          if (slot === "bottom") { blocks.push(rect(block, 16, 21, right-17, 10, .48)); continue; }
          const pair = Object.values(slots).filter(pos => pos[0] === slot[0]).length > 1;
          blocks.push(rect(block, slot[0] === "l" ? 1 : 46, pair && slot[1] === "b" ? 17 : 1, 13, pair ? 14 : 30, block === "monitor" ? .28 : .55));
        }
        return h("svg", { className:"sd-preset-map", viewBox:"0 0 60 32", "aria-hidden":true }, blocks);
      }

      function Workbench({ ctx }) {
        const [boot, setBoot] = useState({ phase: "loading", error: "", data: null });
        const [layoutState, setLayoutState] = useState({ value: { ...DEFAULT_LAYOUT, slots: { ...DEFAULT_SLOTS } }, revision: 0, warnings: [] });
        const [settingsSnap, setSettingsSnap] = useState(() => ({ values: { ...DEFAULT_SETTINGS, ...i18n.readDisplayModes(window) }, revision: 0, warnings: [] }));
        const languageMode = settingsSnap.values["general.language"];
        const appearance = settingsSnap.values["general.appearance"];
        const [display, setDisplay] = useState(() => ({ lang: i18n.getLanguage(), theme: i18n.resolveAppearance(appearance, window.matchMedia?.("(prefers-color-scheme: dark)")?.matches ?? true) }));
        React.useLayoutEffect(() => {
          const modes = { "general.language": languageMode, "general.appearance": appearance };
          if (boot.phase === "ready") i18n.rememberDisplayModes(window, modes);
          return i18n.watchDisplay(window, modes, setDisplay);
        }, [languageMode, appearance, boot.phase]);
        const displayProps = { lang: display.lang, "data-theme": display.theme };
        const [dismissedSettings, setDismissedSettings] = useState(readDismissedSettings);
        const settingsButtonRef = useRef(null);
        const [viewport, setViewport] = useState(() => window.innerWidth || 1200);
        const [gridHeight, setGridHeight] = useState(() => Math.max(0, (window.innerHeight || 900) - 240));
        const [popover, setPopover] = useState(null);
        const headerRef = useRef(null);
        const layoutPanel = popover === "sd-layout-panel";
        const keyboardHelp = popover === "sd-keyboard-help";
        useEffect(() => {
          if (!popover) return;
          const trigger = headerRef.current?.querySelector(`[aria-controls="${popover}"]`);
          const dismiss = event => {
            if (!trigger?.contains(event.target) && !headerRef.current?.querySelector(".sd-floating")?.contains(event.target)) setPopover(null);
          };
          const escape = event => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.preventDefault(); event.stopPropagation(); setPopover(null); trigger?.focus();
          };
          document.addEventListener("pointerdown", dismiss, true);
          document.addEventListener("keydown", escape, true);
          return () => {
            document.removeEventListener("pointerdown", dismiss, true);
            document.removeEventListener("keydown", escape, true);
          };
        }, [popover]);
        const [settingsOpen, setSettingsOpen] = useState(false);
        const [storageOpen, setStorageOpen] = useState(false);
        const [monitorStatus, setMonitorStatus] = useState({ active: false, get label() { return t("监控未连接，无遥测数据"); } });
        const [settingsGroup, setSettingsGroup] = useState("general");
        const [toast, setToast] = useState(null);
        const [saveState, setSaveState] = useState("idle");
        const [drag, setDrag] = useState(null);
        const [maxByTab, setMaxByTab] = useState({});
        const [paneMaxByTab, setPaneMaxByTab] = useState({});
        const [paneCwdTick, setPaneCwdTick] = useState(0);
        const [terminalFullscreen, setTerminalFullscreen] = useState(false);
        const [panelMenu, setPanelMenu] = useState(null);
        const [dragBlock, setDragBlock] = useState(null);
        const [dropBlock, setDropBlock] = useState(null);
        const [commandInsert, setCommandInsert] = useState(null);
        const commandNonce = useRef(0);
        const [tabs, setTabsRaw] = useState(() => windowShellState.tabs); const tabsRef = useRef(windowShellState.tabs); const [activeTab, setActiveTabRaw] = useState(() => windowShellState.activeTab); const activeTabRef = useRef(windowShellState.activeTab);
        const setTabs = useCallback(next => { const value = typeof next === "function" ? next(windowShellState.tabs) : next; windowShellState.tabs = value; tabsRef.current = value; setTabsRaw(value); }, []);
        const setActiveTab = useCallback(next => { const value = typeof next === "function" ? next(windowShellState.activeTab) : next; windowShellState.activeTab = value; activeTabRef.current = value; setActiveTabRaw(value); }, []);
        const [splitTab, setSplitTabRaw] = useState(() => windowShellState.splitTab); const splitRef = useRef(windowShellState.splitTab);
        const setSplitTab = useCallback(next => { const value = typeof next === "function" ? next(splitRef.current) : next; windowShellState.splitTab = value; splitRef.current = value; setSplitTabRaw(value); }, []);
        const [landing, setLanding] = useState(() => {
          try { return window.sessionStorage.getItem('shelldock.view') !== 'workbench'; } catch { return true; }
        });
        const [activity, setActivity] = useState({});
        const welcome = landing && !tabs.some(tab => tab.status !== 'empty');
        const showLanding = value => {
          setLanding(value); setPopover(null);
          try { window.sessionStorage.setItem('shelldock.view', value ? 'welcome' : 'workbench'); } catch {}
        };
        useEffect(() => { if (landing && !welcome) setLanding(false); }, [landing, welcome]);
        const [catalog, setCatalog] = useState({ hosts: [], folders: [], credentials: { available: false } }); const catalogRef = useRef(catalog);
        const [editor, setEditor] = useState(null); const editorRef = useRef(null); const editorDialogRef = useRef(null);
        const [login, setLogin] = useState(null); const pendingAttempt = useRef(null);
        const [hostKey, setHostKey] = useState(null);
        const [tabMenu, setTabMenu] = useState(null);
        const [renameRequest, setRenameRequest] = useState(null);
        const [blankMenu, setBlankMenu] = useState(null);
        const [managerOpen, setManagerOpen] = useState(false); const managerClose = useRef(false);
        const [nameDialog, setNameDialog] = useState(null); const [moveDialog, setMoveDialog] = useState(null); const [includeDeleted, setIncludeDeleted] = useState(false); const [capabilityNotice, setCapabilityNotice] = useState(null); const [importOpen, setImportOpen] = useState(false); const openImportNotice = () => setImportOpen(true); const openVaultNotice = () => setCapabilityNotice({ get title() { return t('托管密钥库尚未接入'); }, get message() { return t('当前可在连接编辑器的“认证”分区直接指定本机私钥文件。当前版本不包含独立的托管密钥库，不会复制私钥或创建密钥条目。'); } });
        const [closeAfter, setCloseAfter] = useState(() => { try { return window.localStorage.getItem(MANAGER_CLOSE_KEY) === '1'; } catch { return false; } });
        const [confirmRequest, setConfirmRequest] = useState(null);
        const stageRef = useRef(null); const rootRef = useRef(null); const dragCleanup = useRef(null); const gearRef = useRef(null); const layoutTimer = useRef(null); const toastTimer = useRef(null); const settingsRef = useRef(settingsSnap); const committedLayout = useRef(layoutState); const dragRef = useRef(null); const revisionRef = useRef(0); const layoutRef = useRef(layoutState); const layoutGen = useRef(0); const layoutDirty = useRef(false); const layoutInFlight = useRef(false); const broadcastRef = useRef(null); const catalogBroadcastRef = useRef(null); const catalogInstanceId = useRef(typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : 'window-' + Math.random());
        useEffect(() => { settingsRef.current = settingsSnap; }, [settingsSnap]); useEffect(() => { revisionRef.current = layoutState.revision; }, [layoutState.revision]);
        const notify = useCallback((text, kind = "") => { setToast({ kind, get text() { return typeof text === "function" ? text() : text; } }); clearTimeout(toastTimer.current); toastTimer.current = setTimeout(() => setToast(null), 5000); }, []);
        useEffect(() => { const onUnload = event => { const snap = settingsRef.current.values; if (!snap["layout.confirmCloseWindow"]) return; if (!tabsRef.current.some(isActiveSession)) return; event.preventDefault(); event.returnValue = ""; return ""; }; window.addEventListener("beforeunload", onUnload); return () => window.removeEventListener("beforeunload", onUnload); }, []);
        useEffect(() => () => { clearTimeout(toastTimer.current); clearTimeout(layoutTimer.current); dragCleanup.current?.(); }, []);
        useEffect(() => { const el = stageRef.current; const measure = () => { const box = el ? el.getBoundingClientRect() : null; const width = box ? box.width : 0; const height = box ? box.height : 0; setViewport(Math.round(width > 0 ? width : (window.innerWidth || 1200))); setGridHeight(Math.round(height > 0 ? height : Math.max(0, (window.innerHeight || 900) - 240))); }; measure(); window.addEventListener("resize", measure); const observer = el && typeof ResizeObserver === "function" ? new ResizeObserver(measure) : null; observer?.observe(el); return () => { window.removeEventListener("resize", measure); observer?.disconnect(); }; }, [boot.phase, terminalFullscreen, welcome]);
        useEffect(() => { let cancelled = false; api("/bootstrap").then(data => { if (cancelled) return; const normalized = normalizeBootstrap(data); const dir = { hosts:data.hosts || [], folders:data.folders || [], credentials:data.credentials || { available:false } }; catalogRef.current = dir; setCatalog(dir); setBoot({ phase: "ready", error: "", data }); setSettingsSnap(normalized.settings); setLayoutState(normalized.layout); layoutRef.current = normalized.layout; committedLayout.current = normalized.layout; revisionRef.current = normalized.layout.revision; const firstError = normalized.warnings.find(w => !isUnknownSetting(w)); if (firstError) notify(() => hostMessage(firstError.message), "error"); }).catch(error => { if (!cancelled) setBoot({ phase: "error", error, data: null }); }); return () => { cancelled = true; }; }, [notify]);
        const refreshFromStore = useCallback(async () => { try { const data = await api("/bootstrap"); const n = normalizeBootstrap(data); if (n.settings.revision > settingsRef.current.revision) { setSettingsSnap(n.settings); settingsRef.current = n.settings; } if (n.layout.revision > committedLayout.current.revision) { committedLayout.current = n.layout; revisionRef.current = n.layout.revision; if (!layoutDirty.current && !layoutInFlight.current) { layoutRef.current = n.layout; setLayoutState(n.layout); } } } catch { /* retain last committed view */ } }, []);
        useEffect(() => { let channel; try { channel = new BroadcastChannel("shelldock.preferences.v1"); broadcastRef.current = channel; channel.onmessage = event => { const msg = event.data; if (!msg || msg.type !== "settings") return; if (msg.settings.revision > settingsRef.current.revision) { setSettingsSnap(msg.settings); settingsRef.current = msg.settings; } }; } catch { channel = null; } const onFocus = () => refreshFromStore(); window.addEventListener("focus", onFocus); document.addEventListener("visibilitychange", onFocus); return () => { try { channel?.close(); } catch {} if (broadcastRef.current === channel) broadcastRef.current = null; window.removeEventListener("focus", onFocus); document.removeEventListener("visibilitychange", onFocus); }; }, [refreshFromStore]);
        const persistLayout = useCallback(async () => { if (layoutInFlight.current) return; layoutInFlight.current = true; try { while (true) { const gen = layoutGen.current; const next = layoutRef.current; try { const res = await api("/layout", { method: "POST", body: { layout: next.value, baseRevision: revisionRef.current } }); committedLayout.current = { value: res.layout.value, revision: res.layout.revision }; revisionRef.current = res.layout.revision; if (layoutGen.current === gen) { layoutDirty.current = false; layoutRef.current = committedLayout.current; setLayoutState({ value: res.layout.value, revision: res.layout.revision, warnings: [] }); setSaveState("saved"); break; } } catch (error) { layoutGen.current += 1; layoutDirty.current = false; layoutRef.current = committedLayout.current; setLayoutState(committedLayout.current); setSaveState("error"); await refreshFromStore(); if (!layoutDirty.current) layoutRef.current = committedLayout.current; notify(() => t("布局未保存：") + errorText(error) + t("。已恢复最近一次提交的尺寸。"), "error"); break; } } } finally { layoutInFlight.current = false; } }, [notify, refreshFromStore]);
        const updateLayout = useCallback(nextOrFn => { const value = typeof nextOrFn === "function" ? nextOrFn(layoutRef.current.value) : nextOrFn; const clean = sanitizeLayout(value); layoutGen.current += 1; layoutDirty.current = true; layoutRef.current = { ...layoutRef.current, ...committedLayout.current, value: clean }; setLayoutState(prev => ({ ...prev, value: clean })); setSaveState("saving"); clearTimeout(layoutTimer.current); layoutTimer.current = setTimeout(() => { layoutTimer.current = null; persistLayout(); }, 320); }, [persistLayout]);
        const resetKey = key => updateLayout(prev => ({ ...prev, [key]: DEFAULT_LAYOUT[key] }));
        const exitBrowserFullscreen = () => { try { if (document.fullscreenElement) { const pending = document.exitFullscreen?.(); pending?.catch?.(() => {}); } } catch {} };
        const toggleTerminalFullscreen = () => { const next = !terminalFullscreen; setTerminalFullscreen(next); setPanelMenu(null); setPopover(null); try { if (next) { const pending = document.documentElement.requestFullscreen?.(); pending?.catch?.(() => {}); } else exitBrowserFullscreen(); } catch {} };
        const applySlots = (slots, options = {}) => { const next = normalizeSlots(slots); updateLayout(prev => ({ ...prev, slots: next, ...(options.revealDock ? { dockHidden: false } : {}) })); };
        const applyMove = (block, target) => { const res = moveBlock(layoutRef.current.value, block, target); if (!res.ok) { notify(() => res.reason || t("不能移动到这个位置"), "error"); setPanelMenu(null); return res; } if (res.changed) applySlots(res.slots, { revealDock: target === "rt" || target === "rb" }); setPanelMenu(null); setDropBlock(null); return res; };
        const openPanelMenu = (block, event) => { const rect = event.currentTarget?.getBoundingClientRect?.(); const x = event.clientX || (rect ? rect.left + 24 : 24); const y = event.clientY || (rect ? rect.top + 24 : 24); setPanelMenu({ block, x, y }); };
        const openTool = toolId => { if (!Object.hasOwn(TOOL_MIN, toolId)) return; if (terminalFullscreen) { setTerminalFullscreen(false); exitBrowserFullscreen(); } updateLayout(prev => ({ ...prev, activeTool: toolId, toolsCollapsed: false, dockHidden: false })); setPanelMenu(null); };
        const toggleToolsCollapsed = () => { if (terminalFullscreen) return; updateLayout(prev => { if (!prev.toolsCollapsed) { const plan = solveLayout(prev, viewport, gridHeight); const saved = prev.slots.tools === "bottom" ? clamp(plan.bottomToolsHeight, 300, 1600) : clamp(prev.toolsSavedHeight, 300, 1600); return { ...prev, toolsCollapsed: true, toolsSavedHeight: saved }; } return { ...prev, toolsCollapsed: false }; }); setPanelMenu(null); };
        const toggleDockHidden = () => { if (terminalFullscreen) return; const plan = solveLayout(layoutRef.current.value, viewport, gridHeight); if (!plan.dockBlocks.length) return; updateLayout(prev => ({ ...prev, dockHidden: !prev.dockHidden })); setPanelMenu(null); };
        const toggleMaximize = () => { if (terminalFullscreen) return; const key = activeTabRef.current || "__blank__"; setMaxByTab(prev => ({ ...prev, [key]: !prev[key] })); setPanelMenu(null); };
        const insertCommandToTerminal = text => { const clean = String(text ?? "").replace(/[\r\n]+/g, " ").trim(); if (!clean) return; if (terminalFullscreen) { setTerminalFullscreen(false); exitBrowserFullscreen(); } const key = activeTabRef.current || "no-session"; const insertTab = tabsRef.current.find(tab => tab.key === key); const paneId = insertTab && insertTab.status !== 'empty' ? activePaneOf(insertTab) : 'primary'; setMaxByTab(prev => { if (!prev[key]) return prev; const next = { ...prev }; delete next[key]; return next; }); setCommandInsert({ key, paneId, text: clean, nonce: ++commandNonce.current }); setPanelMenu(null); notify(() => t("已放入命令输入框，尚未发送。"), ""); };
        const resetAllLayout = () => { updateLayout(prev => ({ ...DEFAULT_LAYOUT, slots: { ...DEFAULT_SLOTS }, activeTool: prev.activeTool })); setMaxByTab({}); setTerminalFullscreen(false); exitBrowserFullscreen(); setPanelMenu(null); };
        const startBlockDrag = block => { setPanelMenu(null); setDragBlock(block); setDropBlock(null); };
        const canDropBlock = (source, targetBlock) => Boolean(source && source !== targetBlock && moveBlock(layoutRef.current.value, source, layoutRef.current.value.slots[targetBlock]).ok);
        const dropOnBlock = (source, targetBlock) => { const target = layoutRef.current.value.slots[targetBlock]; setDragBlock(null); setDropBlock(null); applyMove(source, target); };
        useEffect(() => { const onFs = () => { if (!document.fullscreenElement) setTerminalFullscreen(false); }; document.addEventListener("fullscreenchange", onFs); return () => document.removeEventListener("fullscreenchange", onFs); }, []);
        useEffect(() => {
          if (boot.phase !== "ready") return;
          const onKey = event => {
            if (event.isComposing) return;
            const editable = event.target && typeof event.target.closest === "function" && event.target.closest("input,textarea,select,[contenteditable='true']");
            const fullKey = (event.ctrlKey || event.metaKey) && !event.altKey && (event.code === "Enter" || event.key === "Enter") && (event.shiftKey || (event.metaKey && !event.ctrlKey));
            if (fullKey) { event.preventDefault(); event.stopPropagation(); toggleTerminalFullscreen(); return; }
            if (terminalFullscreen && event.key === "Escape") { const tab = tabsRef.current.find(item => item.key === activeTabRef.current); if (!tab || tab.status !== "connected") { event.preventDefault(); event.stopPropagation(); setTerminalFullscreen(false); exitBrowserFullscreen(); } return; }
            if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && !editable) {
              if (event.code === "KeyT") { event.preventDefault(); event.stopPropagation(); toggleToolsCollapsed(); }
              else if (event.code === "KeyR") { event.preventDefault(); event.stopPropagation(); toggleDockHidden(); }
            }
          };
          window.addEventListener("keydown", onKey, true);
          return () => window.removeEventListener("keydown", onKey, true);
        }, [boot.phase, terminalFullscreen, viewport, gridHeight, updateLayout, layoutState.value]);
        const saveSettings = useCallback(async patch => { try { const res = await api("/settings", { method: "POST", body: { values: patch, baseRevision: settingsRef.current.revision } }); const next = res.settings; setSettingsSnap(prev => ({ ...prev, values: next.values, revision: next.revision, warnings: [] })); settingsRef.current = { ...settingsRef.current, ...next }; try { broadcastRef.current?.postMessage({ type: "settings", settings: next }); } catch {} return next; } catch (error) { try { const latest = await api("/bootstrap"); const n = normalizeBootstrap(latest); if (n.settings.revision > settingsRef.current.revision) { setSettingsSnap(n.settings); settingsRef.current = n.settings; } } catch {} throw error; } }, []);
        useEffect(() => { tabsRef.current = tabs; windowShellState.tabs = tabs; const active = tabs.find(tab => tab.key === activeTab); document.title = active ? tabLabel(active) + t(' · 远港') : t('远港 · ShellDock'); }, [tabs, activeTab, display.lang]); useEffect(() => { activeTabRef.current = activeTab; windowShellState.activeTab = activeTab; if (splitRef.current === activeTab) setSplitTab(null); }, [activeTab, setSplitTab]); useEffect(() => { if (splitRef.current && !tabs.some(tab => tab.key === splitRef.current && tab.status === "connected")) setSplitTab(null); }, [tabs, setSplitTab]); useEffect(() => { catalogRef.current = catalog; }, [catalog]);
        useEffect(() => { if (activeTab && tabsRef.current.some(tab => tab.key === activeTab && (tab.unread || tab.background))) { const next = tabsRef.current.map(tab => tab.key === activeTab ? { ...tab, unread:false, background:false } : tab); tabsRef.current = next; setTabs(next); } }, [activeTab]);
        const openBlankTab = useCallback(() => { const key = 'tab-' + Date.now() + '-' + Math.random().toString(36).slice(2,8); const tab = { key, hostId:null, title:'快速连接', status:'empty', sessionId:null }; const next = [...tabsRef.current, tab]; tabsRef.current = next; setTabs(next); activeTabRef.current = key; setActiveTab(key); }, []);
        const reloadCatalog = useCallback(async () => { try { const data = await api('/catalog?includeDeleted=1'); const next = { hosts:data.hosts || [], folders:data.folders || [], credentials:data.credentials || { available:false } }; catalogRef.current = next; setCatalog(next); try { catalogBroadcastRef.current?.postMessage({ type:'catalog-changed', origin:catalogInstanceId.current }); } catch {} return next; } catch (error) { notify(() => t('目录刷新失败：') + errorText(error), 'error'); return null; } }, [notify]);
        const removeTab = useCallback(key => { const closing = tabsRef.current.find(tab => tab.key === key); if (closing) { const dropCache = cache => { if (!cache) return; cache.channel = null; cache.screen = null; cache.carry = null; cache.cwd = ''; }; dropCache(closing.screenCache); if (closing.paneCaches) Object.values(closing.paneCaches).forEach(dropCache); closing.screenCache = null; closing.paneCaches = null; } setPaneMaxByTab(prev => { if (!(key in prev)) return prev; const next = { ...prev }; delete next[key]; return next; }); const next = tabsRef.current.filter(tab => tab.key !== key); tabsRef.current = next; setTabs(next); if (splitRef.current === key) setSplitTab(null); if (activeTabRef.current === key) { const fallback = next[next.length - 1]?.key || null; activeTabRef.current = fallback; setActiveTab(fallback); if (fallback === splitRef.current) setSplitTab(null); } }, [setSplitTab, setTabs, setActiveTab]);
        const updateTab = useCallback((key, patch) => { const next = tabsRef.current.map(tab => tab.key === key ? { ...tab, ...patch } : tab); tabsRef.current = next; setTabs(next); }, []);
        const tabTerminalSettings = tab => { const profile = tab && tab.terminalProfile; return profile ? { ...settingsSnap.values, ...profile } : settingsSnap.values; };
        const captureTerminalProfile = () => { const values = (settingsRef.current && settingsRef.current.values) || {}; return { 'terminal.encoding': values['terminal.encoding'] || 'utf-8', 'terminal.term': values['terminal.term'] || 'xterm-256color', 'terminal.backspaceSend': values['terminal.backspaceSend'] === 'ascii' ? 'ascii' : 'del' }; };
        const toggleSplit = tab => { if (!tab || tab.key === activeTabRef.current || tab.status !== "connected") return; setSplitTab(current => current === tab.key ? null : tab.key); if (tab.unread || tab.background) updateTab(tab.key, { unread:false, background:false }); };
        useEffect(() => {
          if (boot.phase !== 'ready') return; let cancelled = false;
          const sync = async (force = false) => {
            if (document.hidden && !force) return;
            try {
              const data = await api('/catalog?includeDeleted=1'); if (cancelled) return;
              const nextCatalog = { hosts:data.hosts || [], folders:data.folders || [], credentials:data.credentials || { available:false } }; catalogRef.current = nextCatalog; setCatalog(nextCatalog);
              const checking = new Set(tabsRef.current.filter(t => t.status === 'connected').map(t => t.sessionId));
              const live = await api('/sessions?activity=1'); if (cancelled) return;
              setActivity(live.activity || {});
              const ids = new Set((live.sessions || []).map(s => s.sessionId));
              let changed = false; const nextTabs = tabsRef.current.map(tab => { if (tab.status === 'connected' && checking.has(tab.sessionId) && !ids.has(tab.sessionId)) { changed = true; return { ...tab, status:'disconnected', reason:'connection-lost', error:t('连接已断开。'), attemptId:null, background:false, unread:false, done:false }; } return tab; });
              if (changed) { tabsRef.current = nextTabs; setTabs(nextTabs); if (splitRef.current && !nextTabs.some(tab => tab.key === splitRef.current && tab.status === 'connected')) setSplitTab(null); }
            } catch { /* 保留现有标签；断线通知由事件流或下一次轮询纠正。 */ }
          };
          const timer = setInterval(sync, 3500); window.addEventListener('focus', sync); const onVisible = () => { if (!document.hidden) void sync(); }; document.addEventListener('visibilitychange', onVisible);
          let channel = null;
          try { channel = new BroadcastChannel('shelldock.catalog.v1'); catalogBroadcastRef.current = channel; channel.onmessage = event => { const msg = event.data; if (msg?.type === 'catalog-changed' && msg.origin !== catalogInstanceId.current) void sync(true); }; } catch { channel = null; }
          let catalogEvents = null; let catalogOpened = false;
          try {
            if (typeof EventSource === 'function') {
              catalogEvents = new EventSource('/shelldock/api/events');
              catalogEvents.onopen = () => { if (!cancelled && catalogOpened) void sync(true); catalogOpened = true; };
              catalogEvents.addEventListener('catalog', () => { if (!cancelled) void sync(true); });
              catalogEvents.addEventListener('session', event => {
                if (cancelled) return; let notice; try { notice = JSON.parse(event.data); } catch { return; } if (notice?.status !== 'disconnected') return;
                const target = tabsRef.current.find(tab => tab.sessionId === notice.sessionId && tab.status === 'connected'); if (!target) return;
                const message = notice.reason === 'keepalive-timeout' ? t('连接已断开：连续三次保活未收到响应。') : t('连接已断开。');
                const nextTabs = tabsRef.current.map(tab => tab.key === target.key ? { ...tab, status:'disconnected', reason:notice.reason || 'connection-lost', error:message, attemptId:null, background:false, unread:false, done:false } : tab); tabsRef.current = nextTabs; setTabs(nextTabs); if (splitRef.current === target.key) setSplitTab(null);
              });
            }
          } catch { catalogEvents?.close(); catalogEvents = null; }
          if (!cancelled) void sync(true);
          return () => { cancelled = true; clearInterval(timer); window.removeEventListener('focus', sync); document.removeEventListener('visibilitychange', onVisible); try { channel?.close(); } catch {} try { catalogEvents?.close(); } catch {} if (catalogBroadcastRef.current === channel) catalogBroadcastRef.current = null; };
        }, [boot.phase]);
        const saveRemembered = useCallback(async (host, secret, remember) => { if (!remember || !secret || !catalogRef.current.credentials.available) return; try { if (host.authType === 'password') await api('/hosts/save', { method:'POST', body:{ id:host.id, baseRevision:host.revision, name:host.name, address:host.address, port:host.port, username:host.username, note:host.note, folderId:host.folderId || null, authType:host.authType, privateKeyPath:null, options:host.options, credential:{ mode:'set', value:secret } } }); else await api('/hosts/passphrase', { method:'POST', body:{ id:host.id, baseRevision:host.revision, passphrase:secret } }); await reloadCatalog(); notify(() => t('已连接；凭据已保存到 DSH 凭据服务。'), ''); } catch (error) { notify(() => t('已连接，但本次凭据未保存：') + errorText(error) + t('。没有降级写入 SQLite 或其它文件。'), 'error'); } }, [notify, reloadCatalog]);
        const runConnect = useCallback(async (host, secret, remember, existingKey = null, forceNewTab = false) => {
          if (!existingKey && !forceNewTab && typeof host?.id === 'string') { const inFlight = tabsRef.current.find(tab => tab.status === 'connecting' && tab.hostId === host.id); if (inFlight) { if (shouldActivateNewTab(settingsRef.current.values, tabsRef.current)) { activeTabRef.current = inFlight.key; setActiveTab(inFlight.key); } return { connected:false, inflight:true }; } }
          const attemptId = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : 'xxxxxxxx-xxxx-4xxx-8xxx-xxxxxxxxxxxx'.replace(/[x]/g, () => Math.floor(Math.random() * 16).toString(16));
          let key = existingKey; let activate = true;
          if (!key) {
            const blank = !forceNewTab ? tabsRef.current.find(tab => tab.key === activeTabRef.current && tab.status === 'empty') : null;
            activate = forceNewTab ? true : shouldActivateNewTab(settingsRef.current.values, tabsRef.current) || Boolean(blank);
            key = blank?.key || ('tab-' + Date.now() + '-' + Math.random().toString(36).slice(2,8));
            const connectionFields = { hostId:host.id, title:host.name, address:host.address, port:host.port, username:host.username, status:'connecting', sessionId:null, attemptId, screenCache:{}, paneLayout:paneLeaf('primary'), activePaneId:'primary', paneCaches:{}, error:null, rawError:null, errorCode:null, reason:null, unread:forceNewTab ? false : !activate, background:forceNewTab ? false : !activate, done:false };
            const tab = blank ? { ...blank, ...connectionFields } : { key, ...connectionFields };
            const next = blank ? tabsRef.current.map(item => item.key === key ? tab : item) : [...tabsRef.current, tab];
            tabsRef.current = next; setTabs(next); if (activate) { activeTabRef.current = key; setActiveTab(key); }
          }
          // Keep every pane's cache across a reconnect: each pane exports its old main-screen
          // history and seeds it into its replacement shell once the new session opens.
          // The terminal profile is frozen for the session's panes: splits inherit the first pane, a reconnect picks up the current settings.
          const terminalProfile = captureTerminalProfile();
          updateTab(key, { hostId:host.id, title:host.name, address:host.address, port:host.port, username:host.username, status:'connecting', attemptId, sessionId:null, error:null, rawError:null, errorCode:null, reason:null, done:false, terminalProfile });
          try {
            const body = { id:host.id, attemptId, transferKey:key, ...(host.authType === 'password' ? (secret ? { password:secret } : {}) : (secret ? { passphrase:secret } : {})) };
            const result = await api('/hosts/connect', { method:'POST', body });
            if (!tabsRef.current.some(t => t.key === key && t.attemptId === attemptId)) {
              await api('/hosts/disconnect', { method:'POST', body:{ sessionId:result.session.sessionId } }); return { cancelled:true };
            }
            const foreground = activeTabRef.current === key;
            updateTab(key, { status:'connected', sessionId:result.session.sessionId, execEnabled:result.session.execEnabled === true, title:result.session.title, attemptId:null, error:'', rawError:null, errorCode:null, reason:null, done:false, ...(foreground ? { unread:false, background:false } : { unread:true, background:true, done:true }) });
            setLogin(null); pendingAttempt.current = null; notify(() => (foreground ? t('已连接 ') : t('后台已连接（未读） ')) + host.name + ' · ' + host.username + '@' + host.address + ':' + host.port, ''); await reloadCatalog(); if (remember) await saveRemembered(host, secret, true); if (managerClose.current) { managerClose.current = false; setManagerOpen(false); } return { connected:true };
          } catch (error) {
            const code = error.code || '';
            if (code === 'CONNECT_CANCELLED') { removeTab(key); pendingAttempt.current = null; setLogin(null); return { keepOpen:false, cancelled:true }; }
            const keyHost = error.details?.hopId ? (catalogRef.current.hosts.find(candidate => candidate.id === error.details.hopId) || host) : host;
            const failedPatch = { status:'failed', error:error.message || String(error), rawError:error.rawMessage, errorCode:code, attemptId:null, background:false, unread:false, done:false };
            if (code === 'HOST_KEY_UNKNOWN') { setLogin(null); pendingAttempt.current = { host, secret, remember, tabKey:key }; setHostKey({ code, details:error.details || {}, host:keyHost, targetHost:host }); return { keepOpen:true, message:t('等待核对主机指纹') }; }
            if (code === 'HOST_KEY_CHANGED') { updateTab(key, failedPatch); pendingAttempt.current = null; setLogin(null); setHostKey({ code, details:error.details || {}, host:keyHost, targetHost:host }); return { keepOpen:true, message:t('主机密钥已变化') }; }
            updateTab(key, failedPatch);
            if (error.details?.retryable === true || ['PASSWORD_REQUIRED','PASSPHRASE_REQUIRED','PASSPHRASE_INVALID'].includes(code)) { setLogin({ host, kind:host.authType === 'password' ? 'password' : 'passphrase', get message() { return errorText(error) + t('。请重新输入后重试；不会改用其他身份。'); }, retry:true, remember, existingKey:key }); return { keepOpen:true, message:error.message, rawMessage:error.rawMessage }; }
            managerClose.current = false; setLogin(null); notify(() => t('连接失败：') + errorText(error), 'error'); return { keepOpen:false, message:error.message };
          }
        }, [notify, reloadCatalog, removeTab, saveRemembered, updateTab]);
        const startConnect = useCallback(async (host, existingKey = null, forceNewTab = false) => {
          if (!host || host.deletedAt) return;
          if (host.authType === 'password' && !host.credential?.configured) {
            setLogin({ host, kind:'password', existingKey, forceNewTab, get message() { return t('此连接未保存可用密码，请输入本次登录密码。'); } }); return;
          }
          await runConnect(host, undefined, true, existingKey, forceNewTab);
        }, [runConnect]);
        const disconnectTab = async tab => {
          if (!tab.sessionId || tab.status !== 'connected') return false;
          try {
            await api('/hosts/disconnect', { method:'POST', body:{ sessionId:tab.sessionId } });
            const current = tabsRef.current.find(t => t.key === tab.key);
            if (current?.sessionId !== tab.sessionId) return false;
            if (current.status === 'connected') updateTab(tab.key, { status:'disconnected', error:t('连接已断开。'), unread:false, background:false });
            return true;
          } catch (error) { notify(() => t('断开失败：') + errorText(error), 'error'); return false; }
        };
        const hostForTab = tab => catalogRef.current.hosts.find(host => host.id === tab.hostId && !host.deletedAt);
        const reconnectTab = async tab => {
          const host = hostForTab(tab);
          if (!host) { notify(() => t('原主机已删除，请在快速连接中重新选择。'), 'error'); return; }
          if (tab.status === 'connected' && !await disconnectTab(tab)) return;
          const current = tabsRef.current.find(t => t.key === tab.key);
          if (!current || isActiveSession(current)) return;
          setActiveTab(tab.key); await startConnect(host, tab.key);
        };
        const closeMenu = restore => { setTabMenu(null); if (restore) tabMenu?.trigger?.focus(); };
        const connectFromManager = host => { managerClose.current = closeAfter; startConnect(host); };
        const submitLogin = async (secret, remember) => { if (!login) return; return runConnect(login.host, secret, remember, login.existingKey || null, login.forceNewTab === true); };
        const cancelLogin = () => { managerClose.current = false; setLogin(null); notify(() => t('已取消登录；没有遗留“连接中”标签，也未建立网络会话。'), ''); };
        const trustPending = async () => { const attempt = pendingAttempt.current; if (!attempt || !hostKey) return; try { await api('/known-hosts/trust', { method:'POST', body:{ challengeId:hostKey.details.challengeId } }); pendingAttempt.current = null; setHostKey(null); await runConnect(attempt.host, attempt.secret, attempt.remember, attempt.tabKey); } catch (error) { pendingAttempt.current = null; updateTab(attempt.tabKey, { status:'failed', error:t('未能信任主机指纹：') + error.message, errorCode:error.code || 'HOST_KEY_TRUST_FAILED', attemptId:null, background:false, unread:false }); setHostKey(null); notify(() => t('未能信任主机指纹：') + errorText(error), 'error'); } };
        const cancelHostKey = () => { const attempt = pendingAttempt.current; if (attempt) updateTab(attempt.tabKey, { status:'failed', error:t('已取消信任主机指纹，未建立会话。'), errorCode:'HOST_KEY_CANCELLED', attemptId:null, background:false, unread:false }); pendingAttempt.current = null; managerClose.current = false; setHostKey(null); notify(() => t('已取消，主机密钥未保存；可核对后重新连接。'), ''); };
        const renameTab = (tab, value, restore = false) => { const cleaned = restore ? '' : String(value ?? '').replace(/[\r\n]+/g, ' ').trim(); const hostTitle = String(tab?.title || '').trim(); const next = !cleaned || cleaned === hostTitle ? null : cleaned; updateTab(tab.key, { customName: next }); notify(() => next ? t('已将会话重命名为「') + next + t('」。') : t('已恢复会话原名「') + hostTitle + t('」。'), ''); };
        const restoreTabName = tab => { if (!tab) return; updateTab(tab.key, { customName: null }); notify(() => t('已恢复会话原名「') + String(tab.title || t('会话')) + t('」。'), ''); };
        const finishClose = async (tab, confirmed = false, silent = false) => {
          try {
            if (tab.status === 'connected') {
              if (!await disconnectTab(tab)) return false;
            } else if (tab.status === 'connecting' && tab.attemptId) {
              const result = await api('/hosts/cancel', { method:'POST', body:{ attemptId:tab.attemptId } });
              if (!result.cancelled && !result.disconnected) { notify(() => t('取消尚未确认，标签仍保留；请等待连接结束后重试。'), 'error'); return false; }
            }
            const current = tabsRef.current.find(t => t.key === tab.key);
            if (current && isActiveSession(current) && current.attemptId !== tab.attemptId) return false;
            if (current) removeTab(tab.key);
            if (silent) return true;
            if (confirmed) { notify(() => t('已关闭 ') + tabLabel(tab) + t('，其它会话未受影响。'), ''); return true; }
            notify(() => tab.status === 'empty' ? t('已关闭空白标签。') : tab.status === 'connecting' ? t('已取消连接并关闭 ') + tabLabel(tab) + t('。') : t('已断开并关闭 ') + tabLabel(tab) + t('。'), ''); return true;
          } catch (error) { notify(() => t('关闭失败：') + errorText(error), 'error'); return false; }
        };
        const finishCloseAll = async targets => {
          let closed = 0; let failed = 0;
          for (const target of targets) { const current = tabsRef.current.find(t => t.key === target.key) || target; const ok = await finishClose(current, false, true); if (ok) closed += 1; else failed += 1; }
          if (failed === 0) notify(() => t('已关闭全部会话（') + closed + t(' 个标签）；可重新连接，应用保持打开。'), '');
          else notify(() => t('已关闭 ') + closed + t(' 个标签，另有 ') + failed + t(' 个未能关闭；其余操作未受影响。'), 'error');
        };
        const closeAllTabs = () => {
          const snapshot = [...tabsRef.current]; if (!snapshot.length) return;
          const active = snapshot.filter(isActiveSession); const connected = active.filter(tab => tab.status === 'connected').length; const connecting = active.filter(tab => tab.status === 'connecting').length; const other = snapshot.length - active.length;
          if (!settingsRef.current.values['layout.confirmCloseSession'] || active.length === 0) { void finishCloseAll(snapshot); return; }
          void (async () => {
            let pendingTransfers = 0; const activeSessions = new Set(active.map(tab => tab.sessionId).filter(Boolean));
            if (activeSessions.size) { try { const listing = await api('/transfers/list'); pendingTransfers = (listing.transfers || []).filter(item => activeSessions.has(item.sessionId) && (item.state === 'queued' || item.state === 'running')).length; } catch { /* best-effort count only */ } }
            setConfirmRequest({ kind:'close-all', tabs:snapshot, get title() { return t('关闭全部会话？'); }, get message() { return t('将关闭 {0} 个标签：断开 {1} 个活动 SSH 会话', snapshot.length, connected) + (connecting ? t('、取消 ') + connecting + t(' 个正在进行的连接') : '') + (other ? t('，并关闭 ') + other + t(' 个其它标签') : '') + t('。') + (pendingTransfers > 0 ? t('将停止相关会话的 ') + pendingTransfers + t(' 个排队或进行中的传输并清理句柄；') : t('相关会话的传输与句柄会被停止并清理；')) + t('应用不会退出。取消不会改动任何会话。'); }, get confirmLabel() { return t('全部关闭'); }, danger:true });
          })();
        };
        const releasePaneCache = cache => { if (!cache) return; cache.channel = null; cache.screen = null; cache.carry = null; cache.cwd = ''; };
        const focusPane = useCallback((tabKey, paneId) => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab) return; const ids = paneNodeIds(normalizePaneLayout(tab.paneLayout, 'primary')); if (!ids.includes(paneId) || tab.activePaneId === paneId) return; updateTab(tabKey, { activePaneId:paneId }); }, [updateTab]);
        const splitPane = useCallback((tabKey, paneId, dir) => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab) return; if (tab.status !== 'connected' || !tab.sessionId) { notify(() => t('当前会话未连接，无法拆分分屏。'), 'error'); return; } const layout = normalizePaneLayout(tab.paneLayout, 'primary'); const ids = paneNodeIds(layout); const target = ids.includes(paneId) ? paneId : ids[0]; const newId = 'pane-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 6); const next = splitPaneLayout(layout, target, newId, dir === 'col' ? 'col' : 'row', 0.5); if (paneNodeIds(next).length === ids.length) return; if (!tab.paneCaches) tab.paneCaches = {}; tab.paneCaches[newId] = {}; updateTab(tabKey, { paneLayout:next, activePaneId:newId }); setPaneMaxByTab(prev => prev[tabKey] ? { ...prev, [tabKey]:false } : prev); notify(() => t('已创建新分屏；新分屏正在打开独立 Shell。'), ''); }, [notify, updateTab]);
        const setPaneRatio = useCallback((tabKey, splitId, ratio) => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab) return; const layout = normalizePaneLayout(tab.paneLayout, 'primary'); const next = updateSplitLayout(layout, splitId, node => ({ ...node, ratio:clampPaneRatio(ratio) })); updateTab(tabKey, { paneLayout:next }); }, [updateTab]);
        const equalizePanes = useCallback(tabKey => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab || !tab.paneLayout || countPaneLeaves(tab.paneLayout) < 2) return; updateTab(tabKey, { paneLayout:equalizePaneLayout(normalizePaneLayout(tab.paneLayout, 'primary')) }); notify(() => t('已平均分配所有分屏。'), ''); }, [notify, updateTab]);
        const movePane = useCallback((tabKey, sourceId, targetId, side) => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab) return; const layout = normalizePaneLayout(tab.paneLayout, 'primary'); const next = movePaneLayout(layout, sourceId, targetId, side); if (next === layout) return; updateTab(tabKey, { paneLayout:next, activePaneId:sourceId }); notify(() => t('已移动分屏。'), ''); }, [notify, updateTab]);
        const togglePaneMax = useCallback(tabKey => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab || countPaneLeaves(normalizePaneLayout(tab.paneLayout, 'primary')) < 2) return; setPaneMaxByTab(prev => ({ ...prev, [tabKey]:!prev[tabKey] })); }, []);
        const closePane = useCallback((tabKey, paneId, options = {}) => {
          const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab) return;
          const layout = normalizePaneLayout(tab.paneLayout, 'primary'); const ids = paneNodeIds(layout); const target = ids.includes(paneId) ? paneId : activePaneOf(tab);
          if (ids.length <= 1) { closeTab(tab); return; }
          const cache = target === 'primary' ? tab.screenCache : tab.paneCaches && tab.paneCaches[target]; const terminalId = cache && cache.channel && cache.channel.terminalId;
          if (terminalId && !options.alreadyClosed) { try { api('/terminal/close', { method:'POST', body:{ terminalId } }).catch(() => {}); } catch {} }
          releasePaneCache(cache); if (tab.paneCaches) delete tab.paneCaches[target];
          const next = removePaneLeaf(layout, target) || paneLeaf('primary'); const nextIds = paneNodeIds(next);
          const index = ids.indexOf(target); let nextActive = tab.activePaneId; if (!nextIds.includes(nextActive) || target === nextActive) { nextActive = (index > 0 && ids[index - 1] !== target ? ids[index - 1] : null) || (ids[index + 1] && ids[index + 1] !== target ? ids[index + 1] : null) || nextIds[0]; }
          updateTab(tabKey, { paneLayout:next, activePaneId:nextActive }); setPaneMaxByTab(prev => prev[tabKey] ? { ...prev, [tabKey]:false } : prev);
          if (!options.silent) notify(() => t('已关闭分屏；该分屏的 Shell 已结束，其余分屏继续运行。'), '');
        }, [api, notify, updateTab]);
        const handlePaneShellExit = useCallback((tabKey, paneId) => { const tab = tabsRef.current.find(item => item.key === tabKey); if (!tab) return; const layout = normalizePaneLayout(tab.paneLayout, 'primary'); const ids = paneNodeIds(layout); if (ids.length <= 1) return; closePane(tabKey, paneId, { alreadyClosed:true, silent:true }); notify(() => t('一个分屏的 Shell 已退出，已关闭该分屏；其余分屏继续运行。'), 'info'); }, [closePane, notify]);
        const handlePaneCwd = useCallback(tabKey => { if (tabKey === activeTabRef.current) setPaneCwdTick(value => value + 1); }, []);
        const handlePaneReady = useCallback(tabKey => { if (tabKey === activeTabRef.current) setPaneCwdTick(value => value + 1); }, []);
        const onRunAllCommands = useCallback(async (command, chosenTargets) => {
          const targets = checkedCommandTargets(tabsRef.current, chosenTargets);
          if (!targets.length) return { results:[] };
          const results = await Promise.all(targets.map(async ({ sessionId, label, detail, terminalId }) => {
            const body = { sessionId, command };
            if (terminalId) body.terminalId = terminalId;
            try {
              const res = await api('/commands/run', { method:'POST', body });
              return { sessionId, label, detail, ok:true, res };
            } catch (error) { return { sessionId, label, detail, ok:false, error:error.message || String(error) }; }
          }));
          return { results };
        }, [api]);
        useEffect(() => { if (boot.phase !== 'ready') return; const onKey = event => { if (!event.ctrlKey || !event.altKey || event.shiftKey || event.metaKey) return; const dir = event.key === 'ArrowLeft' ? 'left' : event.key === 'ArrowRight' ? 'right' : event.key === 'ArrowUp' ? 'up' : event.key === 'ArrowDown' ? 'down' : null; if (!dir) return; const tab = tabsRef.current.find(item => item.key === activeTabRef.current); if (!tab || tab.status !== 'connected') return; const ids = paneNodeIds(normalizePaneLayout(tab.paneLayout, 'primary')); if (ids.length < 2) return; const rects = []; for (const id of ids) { const el = document.querySelector('[data-pane-id="' + id + '"]'); if (!el) continue; const rect = el.getBoundingClientRect(); if (rect.width > 0 && rect.height > 0) rects.push({ id, left:rect.left, top:rect.top, width:rect.width, height:rect.height }); } const next = nearestPaneInDirection(rects, activePaneOf(tab), dir); if (!next) return; event.preventDefault(); event.stopPropagation(); focusPane(tab.key, next); requestAnimationFrame(() => { const root = document.querySelector('[data-pane-id="' + next + '"]'); const capture = root && root.querySelector('.xd-term-capture'); try { capture && capture.focus({ preventScroll:true }); } catch {} }); }; window.addEventListener('keydown', onKey, true); return () => window.removeEventListener('keydown', onKey, true); }, [boot.phase, focusPane]);
        const paneActions = { splitPane, focusPane, closePane, setRatio:setPaneRatio, equalize:equalizePanes, movePane, toggleMax:togglePaneMax, shellExit:handlePaneShellExit, paneCwd:handlePaneCwd, paneReady:handlePaneReady, reconnect:reconnectTab };
        const closeTab = tab => {
          const live = tab ? tabsRef.current.find(item => item.key === tab.key) || tab : null;
          if (live && live.status === 'connected' && live.paneLayout && countPaneLeaves(normalizePaneLayout(live.paneLayout, 'primary')) > 1) { closePane(live.key, activePaneOf(live)); return; }
          if (!settingsRef.current.values['layout.confirmCloseSession'] || !isActiveSession(tab)) { void finishClose(tab); return; }
          void (async () => { let pendingTransfers = 0; if (tab.sessionId) { try { const listing = await api('/transfers/list'); pendingTransfers = (listing.transfers || []).filter(item => item.sessionId === tab.sessionId && (item.state === 'queued' || item.state === 'running')).length; } catch { /* The disconnect still cancels transfers on the host; this is a best-effort count for the dialog. */ } } const connected = tab.status === 'connected'; setConfirmRequest({ kind:'close-session', tab, get title() { return connected ? t('关闭活动会话？') : t('取消正在进行的连接？'); }, get message() { return (connected ? t('确认后断开「') + tabLabel(tab) + t('」并关闭此标签；') : t('确认后停止连接「') + tabLabel(tab) + t('」并关闭此标签；')) + (pendingTransfers > 0 ? t('将停止该会话的 ') + pendingTransfers + t(' 个排队或进行中的传输并清理句柄；') : t('该会话的传输与句柄会被停止并清理；')) + t('其它会话、标签和已保存连接不受影响。取消不会改动该会话。'); }, get confirmLabel() { return connected ? t('断开并关闭') : t('取消连接'); }, danger:true }); })(); };
        const openEditor = (host = null, options = {}) => { if (editorRef.current) { try { editorDialogRef.current?.focus?.(); } catch {} notify(() => t('已有连接编辑器打开；请先完成或取消当前草稿。'), ''); return; } const next = host ? { host, initial: options.copy ? { ...host, name:host.name + t(' 副本'), credential:undefined } : host, copy:Boolean(options.copy) } : { host:null, initial:{ folderId:options.folderId || null, authType:'password' }, copy:false }; editorRef.current = next; setEditor(next); };
        const closeEditor = () => { editorRef.current = null; setEditor(null); };
        const onHostSaved = async (host, savedAsNew, justReload = false, oneTimeSecret = null) => { await reloadCatalog(); closeEditor(); if (welcome && !justReload) showLanding(false); if (justReload) return; if (oneTimeSecret) { notify(() => (savedAsNew ? t('已另存为新连接「') : t('已保存连接「')) + host.name + t('」。本次凭据未写入凭据服务，正在用于建立当前会话。'), ''); await runConnect(host, oneTimeSecret, false); } else notify(() => (savedAsNew ? t('已另存为新连接「') : t('已保存连接「')) + host.name + t('」。连接页与管理器已同步更新。'), ''); };
        const openNameDialog = (mode, parentId, node = null) => { setNameDialog({ mode, parentId:parentId || null, node, parentName: parentId ? folderPathNames(catalogRef.current.folders, parentId).join(' / ') : '' }); };
        const saveFolderName = async name => { const req = nameDialog; if (!req) return; if (req.mode === 'session') { const tab = tabsRef.current.find(item => item.key === req.node.key); if (tab) renameTab(tab, name); setNameDialog(null); return; } try { if (req.mode === 'rename') await api('/folders/save', { method:'POST', body:{ id:req.node.id, baseRevision:req.node.revision, name, parentId:req.node.parentId || null } }); else await api('/folders/save', { method:'POST', body:{ name, parentId:req.parentId || null } }); setNameDialog(null); await reloadCatalog(); notify(() => req.mode === 'rename' ? t('文件夹已重命名。') : t('文件夹已创建。'), ''); } catch (error) { await reloadCatalog(); throw error; } };
        const requestDeleteHost = host => setConfirmRequest({ kind:'delete-host', host, get title() { return t('删除连接？'); }, get message() { return t('将「') + host.name + t('」标记为已删除，不会删除其它主机或文件夹。已保存凭据不显示，物理清理遵循后续保留策略。'); }, get confirmLabel() { return t('删除连接'); }, danger:true });
        const requestDeleteFolder = folder => { const hs = catalogRef.current.hosts.filter(h => !h.deletedAt && h.folderId === folder.id).length; const fs = catalogRef.current.folders.filter(f => !f.deletedAt && f.parentId === folder.id).length; const parentName = folder.parentId ? folderPathNames(catalogRef.current.folders, folder.parentId).join(' / ') : ''; setConfirmRequest({ kind:'delete-folder', folder, get title() { return t('删除文件夹？'); }, get message() { return t('只删除文件夹「') + folder.name + t('」，不删除主机或子文件夹。它的 ') + hs + t(' 台主机和 ') + fs + t(' 个子文件夹将保留并提升到上一级（') + (parentName || t('根目录')) + t('），直接子项保持原有相对顺序。已删除主机不会被彻底清除。取消不改动数据。'); }, get confirmLabel() { return t('删除文件夹'); }, danger:true }); };
        const onMoveConfirm = async folderId => { const req = moveDialog; if (!req) return; try { await api('/catalog/move', { method:'POST', body:{ kind:req.kind, id:req.node.id, folderId:folderId || null, baseRevision:req.node.revision } }); setMoveDialog(null); await reloadCatalog(); notify(() => t('已移动「') + req.node.name + t('」。'), ''); } catch (error) { await reloadCatalog(); notify(() => t('未移动：') + errorText(error), 'error'); } };
        const clearRecent = async () => { try { const result = await api('/hosts/clear-recent', { method:'POST', body:{} }); await reloadCatalog(); notify(() => t('已清空最近记录（') + result.cleared + t(' 项）；主机、文件夹和凭据均保留。'), ''); } catch (error) { notify(() => t('清空最近失败：') + errorText(error), 'error'); } };
        const toggleCloseAfter = value => { setCloseAfter(value); try { window.localStorage.setItem(MANAGER_CLOSE_KEY, value ? '1' : '0'); } catch {} };
        const confirmAction = async () => { const req = confirmRequest; setConfirmRequest(null); if (!req) return; if (req.kind === 'close-session') return finishClose(req.tab, true); if (req.kind === 'close-all') return finishCloseAll(req.tabs); try { if (req.kind === 'delete-host') { await api('/hosts/delete', { method:'POST', body:{ id:req.host.id, baseRevision:req.host.revision } }); notify(() => t('已删除连接「') + req.host.name + t('」。'), ''); } else if (req.kind === 'delete-folder') { const result = await api('/folders/delete', { method:'POST', body:{ id:req.folder.id, baseRevision:req.folder.revision } }); notify(() => t('已删除文件夹「') + req.folder.name + t('」；保留并提升了 ') + result.result.promotedHosts + t(' 台主机和 ') + result.result.promotedFolders + t(' 个子文件夹。'), ''); } await reloadCatalog(); } catch (error) { notify(() => t('未删除：') + errorText(error), 'error'); await reloadCatalog(); } };
        const activeSession = tabs.find(tab => tab.key === activeTab) || null; const splitSession = activeSession?.status === 'connected' && splitTab && splitTab !== activeTab ? tabs.find(tab => tab.key === splitTab && tab.status === "connected") || null : null; const liveTabs = tabs.filter(tab => tab.status !== "empty"); const connectedCount = tabs.filter(tab => tab.status === "connected").length; const connectingCount = tabs.filter(tab => tab.status === "connecting").length;
        const menuTab = tabMenu && tabs.find(tab => tab.key === tabMenu.tabKey);
        const sessionNames = Object.fromEntries(tabs.filter(tab => tab.sessionId).map(tab => [tab.sessionId, tabLabel(tab)]));
        const attention = new Set(activity.attention || []);
        const pending = tabs.filter(tab => tab.status === 'connected' && attention.has(tab.sessionId));
        const taskCount = (activity.active || 0) + (activity.failed || 0) + pending.length;
        const target = activeSession?.status === 'connected' ? endpoint(activeSession) : null;
        const activePane = activeSession && activePaneOf(activeSession);
        const screen = activePane === 'primary' ? activeSession?.screenCache : activeSession?.paneCaches?.[activePane];
        const em = screen?.channel?.emulator;
        const settingsReturnRef = useRef(null);
        const refsFocusTab = key => { const el = document.querySelector("[role=tablist] [role=tab][aria-selected=true]"); el?.focus?.(); };
        const openSettings = (group = "general", trigger) => { const active = trigger || (document.activeElement && document.activeElement.tagName !== "BODY" ? document.activeElement : null); settingsReturnRef.current = active || gearRef.current; setSettingsGroup(group); setSettingsOpen(true); };
        const closeSettings = () => { setSettingsOpen(false); };

        const onSeparatorDown = (event, kind) => {
          event.stopPropagation(); dragCleanup.current?.();
          const startX = event.clientX, startY = event.clientY; const start = { ...layoutState.value, slots: { ...layoutState.value.slots } }; const plan = solveLayout(start, viewport, gridHeight);
          const slots = start.slots; const monitorInDock = slots.monitor === "rt" || slots.monitor === "rb";
          const monitorVal = monitorInDock ? plan.dockMonitorHeight : plan.monitorHeight;
          const monitorColBlocks = (slots.monitor === "lt" || slots.monitor === "lb") ? ["monitor", "sessions"].filter(block => ["lt", "lb"].includes(slots[block])) : ["monitor", "sessions", "tools"].filter(block => ["rt", "rb"].includes(slots[block]));
          const monitorTop = slots.monitor === "lt" || slots.monitor === "rt"; const monitorSign = monitorColBlocks.length > 1 && !monitorTop ? -1 : 1; const monitorMax = monitorInDock ? plan.dockMonitorMax : plan.monitorMax;
          const dockMin = plan.dockBlocks.includes("tools") ? (TOOL_MIN[start.activeTool] || TOOLS[0].min) : 280;
          const startVal = kind === "vertical" ? plan.leftWidth : kind === "dock" ? plan.dockWidth : kind === "monitor" ? monitorVal : plan.terminalHeight;
          dragRef.current = { kind, startX, startY, start, startVal, monitorSign, monitorMax, dockMin }; setDrag(kind);
          const onMove = ev => { const cur = dragRef.current; if (!cur) return; const dx = ev.clientX - cur.startX, dy = ev.clientY - cur.startY;
            if (cur.kind === "vertical") updateLayout({ ...cur.start, leftWidth: clamp(cur.startVal + dx, 240, 420) });
            else if (cur.kind === "dock") updateLayout({ ...cur.start, toolsDockWidth: clamp(cur.startVal - dx, cur.dockMin, RIGHT_WIDTH_MAX) });
            else if (cur.kind === "monitor") updateLayout({ ...cur.start, monitorHeight: clamp(cur.startVal + cur.monitorSign * dy, 110, cur.monitorMax) });
            else if (cur.kind === "terminal") updateLayout({ ...cur.start, terminalHeight: clamp(cur.startVal + dy, 300, cur.max || solveLayout(cur.start, viewport, gridHeight).terminalMax) }); };
          const detach = () => { window.removeEventListener("pointermove", onMove); window.removeEventListener("pointerup", onUp); window.removeEventListener("pointercancel", onUp); if (dragCleanup.current === detach) dragCleanup.current = null; };
          const onUp = () => { dragRef.current = null; setDrag(null); detach(); }; dragCleanup.current = detach; window.addEventListener("pointermove", onMove); window.addEventListener("pointerup", onUp); window.addEventListener("pointercancel", onUp);
        };
        const onSeparatorKey = (event, kind) => {
          const step = event.shiftKey ? 40 : 12; let dir = 0; if (event.key === "ArrowLeft" || event.key === "ArrowUp" || event.key === "Home") dir = -1; else if (event.key === "ArrowRight" || event.key === "ArrowDown" || event.key === "End") dir = 1; if (!dir) return;
          if ((kind === "vertical" || kind === "dock") && (event.key === "ArrowUp" || event.key === "ArrowDown")) return; if ((kind === "monitor" || kind === "terminal") && (event.key === "ArrowLeft" || event.key === "ArrowRight")) return;
          event.preventDefault(); const cur = { ...layoutState.value, slots: { ...layoutState.value.slots } }; const plan = solveLayout(cur, viewport, gridHeight);
          if (kind === "vertical") { const target = event.key === "Home" ? 240 : event.key === "End" ? 420 : plan.leftWidth + dir * step; updateLayout({ ...cur, leftWidth: clamp(target, 240, 420) }); return; }
          if (kind === "dock") { const min = plan.dockBlocks.includes("tools") ? (TOOL_MIN[cur.activeTool] || TOOLS[0].min) : 280; const target = event.key === "Home" ? min : event.key === "End" ? RIGHT_WIDTH_MAX : plan.dockWidth - dir * step; updateLayout({ ...cur, toolsDockWidth: clamp(target, min, RIGHT_WIDTH_MAX) }); return; }
          if (kind === "monitor") { const inDock = cur.slots.monitor === "rt" || cur.slots.monitor === "rb"; const blocks = inDock ? ["monitor", "sessions", "tools"].filter(block => ["rt", "rb"].includes(cur.slots[block])) : ["monitor", "sessions"].filter(block => ["lt", "lb"].includes(cur.slots[block])); const top = cur.slots.monitor === "lt" || cur.slots.monitor === "rt"; const sign = blocks.length > 1 && !top ? -1 : 1; const value = inDock ? plan.dockMonitorHeight : plan.monitorHeight; const max = inDock ? plan.dockMonitorMax : plan.monitorMax; const target = event.key === "Home" ? 110 : event.key === "End" ? max : value + sign * dir * step; updateLayout({ ...cur, monitorHeight: clamp(target, 110, max) }); return; }
          if (kind === "terminal") { const target = event.key === "Home" ? 300 : event.key === "End" ? plan.terminalMax : plan.terminalHeight + dir * step; updateLayout({ ...cur, terminalHeight: clamp(target, 300, plan.terminalMax) }); }
        };
        if (boot.phase === "loading") return h("div", { className: "sd-root", ...displayProps, ref: rootRef }, h("style", null, STYLE + STAGE2_STYLE + (window.__ShellDockExt?.STYLE || "")), h("div", { role: "status", style: { padding: "28px", fontSize: "13px", color: "var(--sd-muted)" } }, t("正在打开远港本地工作台…")));
        if (boot.phase === "error") return h("div", { className: "sd-root", ...displayProps, ref: rootRef }, h("style", null, STYLE + STAGE2_STYLE + (window.__ShellDockExt?.STYLE || "")), h("div", { style: { padding: "24px", maxWidth: "560px" } }, h("h2", { style: { marginTop: 0, fontSize: "16px" } }, t("远港无法打开本地存档")), h("div", { className: "sd-banner error", role: "alert" }, errorText(boot.error)), h("button", { className: "sd-btn", style: { marginTop: "12px" }, onClick: () => window.location.reload() }, t("重试连接"))));
        const notices = recoveryNotices(settingsSnap.warnings.concat(layoutState.warnings || []), dismissedSettings);
        const settings = settingsSnap.values; const layout = layoutState.value; const plan = solveLayout(layout, viewport, gridHeight); const activeTool = plan.activeTool; const slots = plan.slots;
        const activeKey = activeTabRef.current || "__blank__"; const maximized = maxByTab[activeKey] === true; const toolsRight = slots.tools === "rt" || slots.tools === "rb";
        const shortSlot = { lt: t("左上"), lb: t("左下"), rt: t("右上"), rb: t("右下"), bottom: t("终端下方") }; const toolTabLabel = slots.tools === "rt" ? t("右上：工具六页") : t("右下：工具六页");
        const dragProps = block => ({ block, draggable: true, dragBlock, dropActive: dropBlock === slots[block], canDrop: canDropBlock, onDragStart: startBlockDrag, onDragEnd: () => { setDragBlock(null); setDropBlock(null); }, onDragOverBlock: (source, target) => setDropBlock(slots[target]), onDragLeaveBlock: target => setDropBlock(current => current === slots[target] ? null : current), onDropBlock: dropOnBlock, onContextMenu: event => openPanelMenu(block, event) });
        const monitorZone = h(Zone, Object.assign({}, dragProps("monitor"), { title: t("当前会话监控"), ariaLabel: shortSlot[slots.monitor] + t("：当前会话监控"), icon: h(Icon, { size: 15 }), actions: h(StatusDot, { active: monitorStatus.active, label: monitorStatus.label }) }), window.__ShellDockExt ? h(window.__ShellDockExt.MonitorPanel, { h, R: React, api, activeSession: activeSession?.status === "empty" ? null : activeSession, settings: settingsSnap.values, onStatus: setMonitorStatus, onJump: openTool, compact: plan.stacked || (slots.monitor === "rt" || slots.monitor === "rb" ? plan.dockMonitorHeight : plan.monitorHeight) <= 130 }) : h(Empty, { title: t("监控暂不可用"), text: t("扩展脚本未载入") }));
        const sessionsZone = h(Zone, Object.assign({}, dragProps("sessions"), { bodyClass: "sd-sessions-body", title: t("会话 (") + liveTabs.length + ")", ariaLabel: shortSlot[slots.sessions] + t("：会话与连接切换区"), icon: h("svg", { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true }, h("path", { d: "M5 6h14M5 12h14M5 18h9", stroke: "currentColor", strokeWidth: 1.7, strokeLinecap: "round" })), actions: h("div", { className:"sd-quick-actions" }, h("button", { type:"button", className:"sd-iconbtn", onClick: openBlankTab, title:t("＋ 空白标签"), "aria-label":t("＋ 空白标签") }, actionIcon('add')), h("button", { className: "sd-iconbtn", ref: gearRef, "aria-label": t("打开选项中心"), title: t("选项中心"), onClick: event => openSettings("general", event.currentTarget) }, h(IconGear))) }),

          h("div", { className: "sd-body sd-session-connect" }, tabs.length === 0 ? h("div", { className: "sd-empty sd-session-empty" }, h("strong", null, t("还没有 SSH 会话")), h("span", null, t("从下方选择已保存主机，或新建连接。"))) : h(SessionTabs, { tabs, attention, activeTab, splitTab, activeSession, renameRequest, onRename: (tab, value) => renameTab(tab, value), onRestoreName: restoreTabName, onSelect: tab => setActiveTab(tab.key), onClose: closeTab, onToggleSplit: toggleSplit, onReorder: (source, target, edge) => setTabs(prev => reorderTabs(prev, source, target, edge)), onOpenMenu: (tab, point, trigger) => setTabMenu({ tabKey: tab.key, ...point, trigger }), onOpenBlankMenu: point => { setTabMenu(null); setBlankMenu(point); } }), h(QuickConnect, { hosts: catalog.hosts, folders: catalog.folders, tabs, onSelectTab: tab => setActiveTab(tab.key), onConnect: startConnect, onNew: () => openEditor(null, {}), onManager: () => setManagerOpen(true), onImport: openImportNotice, onClearRecent: clearRecent })));
        const terminalZone = h(Zone, { block: "terminal", title: activeSession ? tabLabel(activeSession) : t("主会话"), subtitle: endpoint(activeSession), ariaLabel: toolsRight ? t("中央：终端与命令输入") : t("右上：终端与命令输入"), icon: h("svg", { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", "aria-hidden": true }, h("path", { d: "m5 7 4 5-4 5m7 0h6", stroke: "currentColor", strokeWidth: 1.8, strokeLinecap: "round", strokeLinejoin: "round" })), className: "sd-terminal", actions: h(StatusDot, { active: activeSession?.status === "connected", label: activeSession?.status === "connected" ? t("SSH 会话已连接") : activeSession ? tabPresentation(activeSession).label : t("尚无活动连接") }) },
          window.__ShellDockExt ? (splitSession ? h("div", { className: "sd-terminal-split", "data-testid": "terminal-split", style: { display: "flex", gap: 0, flex: "1 1 0%", minHeight: 0, minWidth: 0, overflow: "hidden" } }, [h("div", { key: "primary-pane", className: "sd-split-pane", role: "group", "aria-label": t("主终端 · ") + tabLabel(activeSession), style: { display: "flex", flexDirection: "column", flex: "1 1 0%", minWidth: 0, minHeight: 0, overflow: "hidden" } }, h(window.__ShellDockExt.TerminalPanel, { key: "primary-" + activeTab, h, R: React, api, activeSession, settings: tabTerminalSettings(activeSession), notify, onReconnect: reconnectTab, commandInsert: activeTab === commandInsert?.key ? commandInsert : null })), h("div", { key: "split-pane", className: "sd-split-pane", role: "group", "aria-label": t("对比终端 · ") + tabLabel(splitSession), style: { display: "flex", flexDirection: "column", flex: "1 1 0%", minWidth: 0, minHeight: 0, overflow: "hidden" } }, h(window.__ShellDockExt.TerminalPanel, { key: "split-" + splitSession.key, h, R: React, api, secondary: true, activeSession: splitSession, settings: tabTerminalSettings(splitSession), notify, onReconnect: reconnectTab }))]) : activeSession && activeSession.status !== 'empty' && window.__ShellDockExt.TerminalPanel ? h(PaneWorkspace, { key: activeSession.key, h, R: React, tab: activeSession, api, settings: tabTerminalSettings(activeSession), notify, commandInsert, maximize: paneMaxByTab[activeSession.key] === true && countPaneLeaves(normalizePaneLayout(activeSession.paneLayout, 'primary')) > 1, actions: paneActions }) : h(window.__ShellDockExt.TerminalPanel, { key: activeTab || "no-session", h, R: React, api, activeSession, settings: tabTerminalSettings(activeSession), notify, onReconnect: activeSession && hostForTab(activeSession) ? reconnectTab : null, commandInsert: activeTab === commandInsert?.key ? commandInsert : null })) : h(Empty, { title: t("终端扩展未载入"), text: t("扩展脚本未载入") }));
        const toolsCollapsed = !maximized && plan.toolsCollapsed; const gridColumns = plan.stacked ? undefined : maximized ? (plan.hasLeft ? plan.leftWidth + "px " + SEPARATOR_SIZE + "px minmax(0,1fr)" : "minmax(0,1fr)") : plan.columns;
        const toolsTabs = h("div", { className: "sd-tabs-row" },
          h("div", { className: "sd-tabs", role: "tablist", "aria-label": t("工具页"), onKeyDown: event => { const i = TOOLS.findIndex(tool => tool.id === activeTool.id); let n = -1; if (event.key === "ArrowRight" || event.key === "ArrowLeft") n = (i + (event.key === "ArrowRight" ? 1 : -1) + TOOLS.length) % TOOLS.length; else if (event.key === "Home") n = 0; else if (event.key === "End") n = TOOLS.length - 1; if (n >= 0) { event.preventDefault(); openTool(TOOLS[n].id); const id = "sd-tool-tab-" + TOOLS[n].id; window.setTimeout(() => document.getElementById(id)?.focus?.(), 0); } } },
            TOOLS.map(tool => h("button", { key: tool.id, className: "sd-tab", role: "tab", id: "sd-tool-tab-" + tool.id, "data-tool": tool.id, "aria-selected": activeTool.id === tool.id, "aria-controls": "sd-tool-pane", tabIndex: activeTool.id === tool.id ? 0 : -1, onClick: () => openTool(tool.id) }, t(tool.label), tool.id === "transfers" && taskCount > 0 ? h("span", { className:pending.length || activity.failed ? "sd-task-count warn" : "sd-task-count" }, taskCount) : null))),
          h("div", { className: "sd-tab-tools" },
            h("button", { type: "button", className: "sd-btn ghost sd-tab-action", "data-action": "collapse-tools", "aria-label": toolsCollapsed ? t("展开工具面板") : t("收起工具面板"), "aria-expanded": String(!toolsCollapsed), disabled: maximized, title: maximized ? t("放大时不能收起，请先还原面板") : toolsCollapsed ? t("展开并恢复原高度") : t("收起后只保留标签行"), onClick: toggleToolsCollapsed }, actionIcon(toolsCollapsed ? 'expand' : 'collapse')),
            h("button", { type: "button", className: "sd-btn ghost sd-tab-action", "data-testid": "tools-maximize", "data-action": "maximize", "aria-label": maximized ? t("还原面板") : t("放大面板"), "aria-pressed": maximized, onClick: toggleMaximize, title: maximized ? t("还原面板") : t("放大面板") }, actionIcon(maximized ? 'restore' : 'maximize')),
            toolsRight && !maximized ? h("button", { type:"button", className:"sd-btn ghost sd-tab-action", "data-action":"hide-dock", onClick:toggleDockHidden, title:t("隐藏右栏"), "aria-label":t("隐藏右栏") }, actionIcon('hide')) : null));
        const toolsZone = h(Zone, Object.assign({}, dragProps("tools"), { bodyClass:"sd-tools-body",
          className:"sd-zone-tools" + (toolsCollapsed ? " sd-zone-collapsed" : "") + (maximized ? " sd-zone-maximized" : ""),
          toolbar:toolsTabs, title:t(activeTool.label), ariaLabel:toolTabLabel, collapsed:toolsCollapsed }),

          toolsCollapsed ? null : h("div", { className: "sd-body", role: "tabpanel", id: "sd-tool-pane", "aria-labelledby": "sd-tool-tab-" + activeTool.id, tabIndex: 0 }, window.__ShellDockExt ? h(window.__ShellDockExt.ToolsPane, { h, R: React, api, tool: activeTool, activeSession, sessionName: activeSession ? tabLabel(activeSession) : '', sessionNames, settings: settingsSnap.values, notify, onJump: openTool, onInsert: insertCommandToTerminal, onRunAll: onRunAllCommands, commandTargets: commandTargetsFor(tabs), paneKey: activeSession && activeSession.status !== 'empty' ? activePaneOf(activeSession) : 'primary', paneCwd: (() => { if (!activeSession || activeSession.status === 'empty') return ''; const paneId = activePaneOf(activeSession); const cache = paneId === 'primary' ? activeSession.screenCache : activeSession.paneCaches && activeSession.paneCaches[paneId]; return cache && cache.cwd || ''; })(), terminalId: (() => { if (!activeSession || activeSession.status === 'empty') return null; const paneId = activePaneOf(activeSession); const cache = paneId === 'primary' ? activeSession.screenCache : activeSession.paneCaches && activeSession.paneCaches[paneId]; return cache && cache.channel && cache.channel.terminalId || null; })(), paneCount: activeSession && activeSession.status !== 'empty' ? countPaneLeaves(normalizePaneLayout(activeSession.paneLayout, 'primary')) : 1, confirmed: (title, message) => window.confirm(message || title) }) : h(Empty, { title: t(activeTool.label) + t(" · 尚未加载"), text: t("扩展脚本未载入") })));
        if (terminalFullscreen) return h("div", { className: "sd-root sd-terminal-fullscreen", ...displayProps, ref: rootRef, "data-reduce-motion": String(Boolean(settings["general.reduceMotion"])), "data-grid": String(settings["layout.showGrid"]) }, h("style", null, STYLE + STAGE2_STYLE + (window.__ShellDockExt?.STYLE || "")), h("div", { className: "sd-shell sd-fullscreen-shell" }, h("div", { className: "sd-grid sd-fullscreen-grid" }, terminalZone), h("div", { className: "sd-fullscreen-hint", role: "status" }, t("全屏终端 · 按 Ctrl+Shift+Enter 或 Esc 退出"))), toast ? h("div", { className: "sd-toast " + toast.kind, role: toast.kind === "error" ? "alert" : "status", "aria-live": "polite" }, toast.text) : null);
        const blockZone = block => block === "monitor" ? monitorZone : block === "sessions" ? sessionsZone : toolsZone;
        const dockMin = plan.dockBlocks.includes("tools") ? (TOOL_MIN[layout.activeTool] || TOOLS[0].min) : 280;
        const slotColumn = (blocks, separator) => { const out = []; blocks.forEach((block, index) => { if (index > 0 && separator) out.push(separator); out.push(blockZone(block)); }); return out; };
        const leftCol = plan.hasLeft ? h("div", { className: "sd-column sd-left", style: { "--sd-monitor-height": plan.monitorHeight + "px", gridTemplateRows: plan.leftRows } }, slotColumn(plan.leftBlocks, plan.leftBlocks.length > 1 ? h(Separator, { orientation: "horizontal", label: t("调整会话监控与会话列表的高度；窄屏下按可用高度收缩，放宽后恢复已保存尺寸"), value: plan.monitorHeight, min: 110, max: plan.monitorMax, dragging: drag === "monitor", testId: "sep-monitor", onPointerDown: event => onSeparatorDown(event, "monitor"), onKeyDown: event => onSeparatorKey(event, "monitor"), onReset: () => resetKey("monitorHeight") }) : null)) : null;
        const dockCol = plan.dockPresent && !plan.dockHidden && !maximized ? h("div", { className: "sd-column sd-dock-col", style: { "--sd-monitor-height": plan.dockMonitorHeight + "px", gridTemplateRows: plan.dockRows } }, slotColumn(plan.dockBlocks, plan.dockBlocks.length > 1 && plan.dockBlocks.includes("monitor") ? h(Separator, { orientation: "horizontal", label: t("调整右栏监控与其余区块的高度"), value: plan.dockMonitorHeight, min: 110, max: plan.dockMonitorMax, dragging: drag === "monitor", testId: "sep-monitor-dock", onPointerDown: event => onSeparatorDown(event, "monitor"), onKeyDown: event => onSeparatorKey(event, "monitor"), onReset: () => resetKey("monitorHeight") }) : null)) : null;
        const verticalSeparator = (key, label, testId, value, min, max, kind, reset, orientationText) => orientationText === "stacked" ? h(Separator, { orientation: "horizontal", label: label + t("（纵向排列时保留设置）"), value, min, max, dragging: drag === kind, testId: testId + "-stacked", onPointerDown: event => onSeparatorDown(event, kind), onKeyDown: event => onSeparatorKey(event, kind), onReset: reset }) : h("div", { className: "sd-vsplit", role: "separator", tabIndex: 0, "aria-label": label, "aria-orientation": "vertical", "aria-valuemin": min, "aria-valuemax": max, "aria-valuenow": value, "aria-valuetext": value + t(" DIP；左右方向键调整，双击恢复默认"), "data-dragging": drag === kind ? "true" : "false", "data-testid": testId, onPointerDown: event => onSeparatorDown(event, kind), onKeyDown: event => onSeparatorKey(event, kind), onDoubleClick: event => { event.preventDefault(); reset(); } });
        const leftSeparator = verticalSeparator("columns", t("调整左右栏宽度"), "sep-columns", plan.leftWidth, 240, 420, "vertical", () => resetKey("leftWidth"), plan.stacked ? "stacked" : "row");
        const dockSeparator = verticalSeparator("dock", t("调整右侧栏宽度"), "sep-dock", plan.dockWidth, dockMin, RIGHT_WIDTH_MAX, "dock", () => resetKey("toolsDockWidth"), plan.stacked ? "stacked" : "row");
        const gridNodes = [];
        if (maximized) { if (plan.hasLeft) { gridNodes.push(leftCol, leftSeparator); } gridNodes.push(h("div", { className: "sd-column sd-right sd-maximized", style: { gridTemplateRows: "minmax(0,1fr)" } }, toolsZone)); }
        else {
          if (leftCol) { gridNodes.push(leftCol); if (plan.dockVisible || plan.dockHidden) gridNodes.push(leftSeparator); else if (plan.hasLeft) gridNodes.push(leftSeparator); }
          const mainColumn = h("div", { className: "sd-column sd-right", style: { "--sd-terminal-height": plan.terminalHeight + "px", gridTemplateRows: plan.mainRows } }, plan.bottomTools && plan.toolsCollapsed ? [terminalZone, toolsZone] : plan.bottomTools ? [terminalZone, h(Separator, { orientation: "horizontal", label: t("调整终端与工具区的高度；窄屏下按可用高度收缩，放宽后恢复已保存尺寸"), value: plan.terminalHeight, min: 300, max: plan.terminalMax, dragging: drag === "terminal", testId: "sep-terminal", onPointerDown: event => onSeparatorDown(event, "terminal"), onKeyDown: event => onSeparatorKey(event, "terminal"), onReset: () => resetKey("terminalHeight") }), toolsZone] : [terminalZone]);
          if (plan.dockVisible) { if (plan.stacked) { gridNodes.push(mainColumn, dockSeparator, dockCol); } else { gridNodes.push(mainColumn, dockSeparator, dockCol); } } else if (plan.dockHidden) { gridNodes.push(mainColumn, h("button", { type: "button", className: "sd-dock-strip", "data-testid": "dock-strip", "aria-label": t("显示右侧栏"), title: t("显示右侧栏（窄条 / 右键菜单 / Alt+Shift+R）"), onClick: toggleDockHidden }, h("span", { "aria-hidden": true }, "◀"), h("span", { className: "sd-dock-strip-text" }, t("栏")))); } else { gridNodes.push(mainColumn); }
        }
        const presetActive = matchPreset({ slots });
        const layoutControls = h("div", { className: "sd-layout-pop", id: "sd-layout-panel", role: "region", "aria-label": t("布局尺寸非拖拽调整") },
          h("div", { className: "sd-layout-section" }, h("div", { className: "sd-layout-caption" }, t("布局预设")), h("div", { className: "sd-preset-list", role: "group", "aria-label": t("布局预设") }, LAYOUT_PRESETS.map(preset => h("button", { key: preset.id, type: "button", className: "sd-btn ghost sd-preset", "data-preset": preset.id, "aria-pressed": presetActive?.id === preset.id, onClick: () => applySlots(preset.slots, { revealDock: true }) }, h(PresetMap, { slots:preset.slots }), t(preset.label)))), h("span", { className: "sd-preset-note" }, t("默认面板在右。切换预设保留尺寸，双击右栏分隔条恢复自动宽度。"))),
          h("div", { className: "sd-layout-fields" }, [{ key: "leftWidth", label: t("左栏宽度"), min: 240, max: 420 }, { key: "rightWidth", label: toolsRight ? t("右栏宽度") : t("右栏最小宽度"), min: 280, max: RIGHT_WIDTH_MAX }, { key: "monitorHeight", label: t("会话监控高度"), min: 110, max: 640 }, { key: "terminalHeight", label: toolsRight ? t("底部布局的终端高度") : t("终端高度"), min: 300, max: 1600 }].map(field => { const monitorInDock = slots.monitor === "rt" || slots.monitor === "rb"; const val = field.key === "leftWidth" ? layout.leftWidth : field.key === "rightWidth" ? (toolsRight ? (plan.dockWidth || layout.toolsDockWidth || 460) : layout.rightWidth) : field.key === "monitorHeight" ? (monitorInDock ? plan.dockMonitorHeight : plan.monitorHeight) : plan.terminalHeight; const fieldMin = field.key === "rightWidth" ? (toolsRight ? dockMin : Math.max(280, TOOL_MIN[layout.activeTool] || 280)) : field.key === "monitorHeight" ? 110 : field.min; const fieldMax = field.key === "rightWidth" ? RIGHT_WIDTH_MAX : field.key === "terminalHeight" ? plan.terminalMax : field.key === "monitorHeight" ? (monitorInDock ? plan.dockMonitorMax : plan.monitorMax) : 420; return h("label", { className: "sd-layout-field", key: field.key }, h("span", null, field.label, " ", h("output", null, val + " DIP")), h("input", { type: "range", min: fieldMin, max: fieldMax, step: 10, value: val, "aria-label": t("调整") + field.label, onChange: event => updateLayout({ ...layout, [field.key === "rightWidth" ? (toolsRight ? "toolsDockWidth" : "rightWidth") : field.key]: Number(event.target.value) }) })); })),
          h("div", { className: "sd-layout-section" }, h("div", { className: "sd-layout-caption" }, t("区块位置")), h("div", { className: "sd-slot-grid" }, BLOCK_IDS.map(block => { const current = slots[block]; const options = BLOCK_SLOTS[block]; return h("label", { className: "sd-layout-field sd-slot-field", key: block }, h("span", null, t(BLOCK_LABELS[block]) + t(" 位置")), h("select", { "data-slot-block": block, "aria-label": t(BLOCK_LABELS[block]) + t("的位置"), value: current, onChange: event => applyMove(block, event.target.value) }, options.map(slot => h("option", { key: slot, value: slot, disabled: slot !== current && !moveBlock(layout, block, slot).ok }, t(SLOT_LABELS[slot]))))); }))),
          h("div", { className: "sd-layout-actions" }, h("span", { style: { fontSize: "11px", color: "var(--sd-muted)" } }, t("拖动分隔条或用方向键调整，双击复位。")), h("div", { role: "group", "aria-label": t("布局操作"), style: { display: "flex", gap: "6px", flexWrap: "wrap" } },
            h("button", { type: "button", className: "sd-btn ghost", onClick: resetAllLayout }, t("全部恢复默认")),
            h("button", { type: "button", className: "sd-btn ghost", onClick: () => applySlots({ ...slots, monitor: slots.sessions, sessions: slots.monitor }) }, t("交换监控与会话")),
            h("button", { type: "button", className: "sd-btn ghost", onClick: () => applyMove("tools", toolsRight ? "bottom" : "rt") }, toolsRight ? t("工具置底") : t("工具移到右侧")))));
        return h("div", { className: "sd-root", ...displayProps, ref: rootRef, "data-reduce-motion": String(Boolean(settings["general.reduceMotion"])), "data-grid": String(settings["layout.showGrid"]) },
          h("style", null, STYLE + STAGE2_STYLE + (window.__ShellDockExt?.STYLE || "")),
          h("div", { className: "sd-shell" },
            h("header", { className: "sd-top", ref: headerRef }, h("div", { className: "sd-brand" }, h(BrandIcon, { className: "sd-mark", size: 34 }), h("div", null, h("h1", { className: "sd-title" }, t("远港 · ShellDock")))), !welcome && h("button", { className:"sd-btn ghost sd-new-host", onClick:() => openEditor(null, {}) }, t("＋ 新建连接")),
              h("div", { className: "sd-actions" }, !welcome && !liveTabs.length && h("button", { className:"sd-btn ghost", onClick:() => showLanding(true) }, t("欢迎页")), !welcome && h("span", { className: "sd-badge" }, h(StatusDot, { active: connectedCount > 0, label: connectedCount > 0 ? t("{0} 个 SSH 会话已连接", connectedCount) : connectingCount > 0 ? t("正在建立 SSH 会话") : t("尚未连接任何会话") }), liveTabs.length ? t("{0} 个会话", liveTabs.length) : t("尚未连接")), h("button", { className: "sd-btn ghost", "aria-expanded": layoutPanel, "aria-controls": "sd-layout-panel", onClick: () => { if (welcome) showLanding(false); setPopover(layoutPanel ? null : "sd-layout-panel"); } }, t("布局与尺寸")), h("button", { className: "sd-btn ghost", "aria-expanded": keyboardHelp, "aria-controls": "sd-keyboard-help", onClick: () => setPopover(keyboardHelp ? null : "sd-keyboard-help") }, t("键盘帮助")), h("button", { className: "sd-btn ghost", ref: settingsButtonRef, onClick: event => { setPopover(null); openSettings("general", event.currentTarget); } }, h(IconGear), t("选项中心")), h("button", { className: "sd-btn ghost", onClick: () => { setPopover(null); setStorageOpen(true); } }, t("存储管理"))),
            popover ? h("div", { className: "sd-floating" },
              keyboardHelp ? h("section", { id: "sd-keyboard-help", className: "sd-key-help", role: "region", "aria-label": t("键盘操作帮助") }, h("h2", null, t("键盘操作")), h("ul", null, h("li", null, t("Tab / Shift+Tab：在当前界面内按顺序移动到下一个或上一个控件，Enter 或空格触发按钮。")), h("li", null, t("在连接搜索框选中主机后按 Enter 发起连接；首次连接核对中按 Tab 到“核对无误，信任并连接”，再按 Enter。")), h("li", null, t("工具页、布局预设与位置选择：方向键或 Home / End 切换选择。")), h("li", null, t("「布局与尺寸」内的滑块用方向键调整，分隔条用方向键调整（按住 Shift 加大步长），双击分隔条或按 Enter 恢复默认；区块可拖到另一区块或空槽，也可用右键菜单或位置下拉框完成相同移动。")), h("li", null, t("Ctrl+Shift+Enter（macOS 为 Cmd+Enter）切换仅终端全屏，Esc 在无连接时退出；Alt+Shift+T 收起/展开工具标签，Alt+Shift+R 隐藏/恢复右侧栏；布局放大只对当前会话有效。")), h("li", null, t("在选项中心或存储管理中按 Esc 关闭；关闭后焦点回到打开它的按钮。终端捕获键盘时，普通 Tab / Shift+Tab 会发送给远端 Shell（补全 / 反向补全）；按 F6 释放键盘捕获，不向远端发送输入，下一次 Tab 可到命令输入和后续控件。")))) : null,
              layoutPanel ? layoutControls : null
            ) : null),
            notices.important.length ? h("div", { className: "sd-banner sd-recovery-banner", role: "status" }, notices.important.map(w => hostMessage(w.message)).join("；")) : null,
            notices.unknown.length ? h("div", { className: "sd-banner sd-unknown-settings" }, h("span", { role: "status" }, t("当前版本不支持以下设置，已忽略：") + notices.unknown.join(t("、"))), h("button", { type: "button", className: "sd-iconbtn", "aria-label": t("关闭并不再提示这些未知设置"), title: t("关闭并不再提示这些未知设置"), onClick: () => { const { next, saved } = rememberDismissedSettings(dismissedSettings, notices.unknown); setDismissedSettings(next); if (!saved) notify(() => t("无法保存偏好，本次已关闭提示，刷新后可能再次显示。")); settingsButtonRef.current?.focus(); } }, actionIcon('close'))) : null,
            welcome ? h(window.__ShellDockExt.Welcome, { h, R:React, endpoint, hosts:quickEntries(catalog.hosts, "").recent,
              onNew:() => openEditor(null, {}), onImport:openImportNotice, onManager:() => setManagerOpen(true),
              onConnect:host => startConnect(host), onWorkbench:() => showLanding(false)
            }) : h("div", { className: "sd-grid" + (plan.stacked ? " stacked" : ""), ref: stageRef, style: { gridTemplateColumns: gridColumns }, "data-testid": "workspace-grid" }, gridNodes),
            !welcome && h("footer", { className:"sd-foot" },
              h("div", { className:"sd-statusline" },
                h(StatusDot, { active:Boolean(target), label:target ? t("SSH 会话已连接") : t("尚无活动连接") }),
                h("span", null, target ? t("SSH 会话已连接") : activeSession ? tabPresentation(activeSession).label : t("尚无活动连接")),
                target && h("bdi", { dir:"ltr", title:target }, target),
                target && em?.cols && em.rows ? h("span", null, em.cols + " × " + em.rows) : null),
              h("div", { className:"sd-statusline" },
                pending.length > 0 && h("button", { className:"sd-task-alert", onClick:() => { setActiveTab(pending[0].key); openTool("transfers"); } },
                  t("外部编辑待处理：{0}", tabLabel(pending[0]))),
                h("button", { className:activity.failed ? "sd-task-alert" : "", onClick:() => openTool("transfers") },
                  t("传输 {0}", activity.active || 0), activity.progress != null && activity.progress < 1 ? " · " + Math.floor(activity.progress * 100) + "%" : "",
                  activity.rate > 0 ? " · " + window.__ShellDockExt.formatRate(activity.rate) + "/s" : "",
                  activity.failed ? t(" · 失败 {0}", activity.failed) : ""),
                h("span", { role:"status", "aria-live":"polite", className:saveState === "error" ? "sd-task-alert" : "" },
                  saveState === "saving" ? t("布局提交中…") : saveState === "saved" ? t("布局已提交") : saveState === "error" ? t("布局未保存") : t("布局已载入")))),
            toast ? h("div", { className: "sd-toast " + toast.kind, role: toast.kind === "error" ? "alert" : "status", "aria-live": "polite" }, toast.text) : null),
          panelMenu ? h(PanelContextMenu, { menu: panelMenu, layout, dockPresent: plan.dockPresent, maximized, onMove: slot => applyMove(panelMenu.block, slot), onClose: () => setPanelMenu(null), onToggleCollapsed: toggleToolsCollapsed, onToggleHide: toggleDockHidden, onMaximize: toggleMaximize, onOpenLayout: () => { setPanelMenu(null); setPopover("sd-layout-panel"); } }) : null,
          menuTab ? h(SessionContextMenu, { menu:tabMenu, tab:menuTab, canConnect:Boolean(hostForTab(menuTab)), onClose:closeMenu,
            onReconnect:reconnectTab, onCopy:tab => startConnect(hostForTab(tab), null, true), onDisconnect:disconnectTab,
            onRename:tab => setRenameRequest({ key:tab.key, nonce:Date.now() + Math.random() }), onRestoreName:restoreTabName, onRemove:closeTab }) : null,
          blankMenu ? h(SessionBlankMenu, { menu:blankMenu, total:tabs.length, onClose:() => setBlankMenu(null), onCloseAll:closeAllTabs }) : null,
          h(SettingsDialog, { open: settingsOpen, snapshot: settingsSnap, onClose: closeSettings, onSave: saveSettings, initialGroup: settingsGroup, returnFocusRef: settingsReturnRef }),
          storageOpen ? h(StorageManagerDialog, { onClose: () => setStorageOpen(false), api, notify }) : null,
          h(ConfirmDialog, { request: confirmRequest, onCancel: () => { const kind = confirmRequest?.kind; setConfirmRequest(null); if (kind === "close-session") notify(() => t("已取消，会话保持连接。"), ""); if (kind === "close-all") notify(() => t("已取消，全部会话保持不变。"), ""); }, onConfirm: confirmAction }),
          editor ? h(HostEditor, { editor, folders: catalog.folders, hosts: catalog.hosts, credentialsAvailable: Boolean(catalog.credentials?.available), terminalSettings: settingsSnap.values, onClose: closeEditor, onSaved: onHostSaved, notify, dialogRef: editorDialogRef }) : null,
          login ? h(LoginPrompt, { request: login, credentialsAvailable: Boolean(catalog.credentials?.available), onCancel: cancelLogin, onSubmit: submitLogin }) : null,
          hostKey ? h(HostKeyDialog, { request: hostKey, onCancel: cancelHostKey, onTrust: trustPending }) : null,
          managerOpen ? h("div", { key:"manager-host", style:{ display:(editor || login || hostKey || nameDialog || moveDialog || confirmRequest || capabilityNotice || importOpen) ? "none" : "contents" } }, h(ConnectionManager, { catalog, includeDeleted, onToggleDeleted: setIncludeDeleted, onRefresh: reloadCatalog, onConnect: connectFromManager, onEdit: host => openEditor(host), onCopy: host => openEditor(host, { copy:true }), onNewHost: folderId => openEditor(null, { folderId }), onNewFolder: parentId => openNameDialog("create", parentId), onRenameFolder: folder => openNameDialog("rename", folder.parentId, folder), onDeleteHost: requestDeleteHost, onDeleteFolder: requestDeleteFolder, onMove: (kind, node) => setMoveDialog({ kind, node }), onImport:openImportNotice, onOpenVault:openVaultNotice, closeAfterConnect: closeAfter, onToggleCloseAfter: toggleCloseAfter, onClose: () => setManagerOpen(false) })) : null,
          nameDialog ? h(NameDialog, { request:nameDialog, onCancel:() => setNameDialog(null), onConfirm:saveFolderName }) : null,
          moveDialog ? h(MoveDialog, { request:moveDialog, folders:catalog.folders, onCancel:() => setMoveDialog(null), onConfirm:onMoveConfirm }) : null,
          importOpen ? h(ImportDialog, { onClose:() => setImportOpen(false), onImported: () => { void reloadCatalog(); } }) : null,
          capabilityNotice ? h(CapabilityNotice, { notice:capabilityNotice, onClose:() => setCapabilityNotice(null) }) : null);
      }

      function apply(ctx) {
        ctx.slots.inject("sidebar.panellist", () => ctx.slots.register({ name: "sidebar.panellist", id: PANEL_ID, order: -100, get label() { return t("远港 ShellDock"); } }, BrandIcon));
        ctx.slots.inject("main", function* () {
          yield ctx.slots.register({ name: "main", key: PANEL_ID, get label() { return t("远港 ShellDock"); } }, Workbench);
          let saved = false; try { saved = window.localStorage.getItem("shelldock.activePanel.v1") === "1"; } catch {}
          if (saved) ctx.layout.selectPanel(PANEL_ID);
        });
        ctx.effect(() => {
          let previous = ctx.layout.panelInfo.getSnapshot().activePanelId;
          if (previous === PANEL_ID) { try { window.localStorage.setItem("shelldock.activePanel.v1", "1"); } catch {} }
          return ctx.layout.panelInfo.subscribe(() => { const active = ctx.layout.panelInfo.getSnapshot().activePanelId; if (active === PANEL_ID) { previous = active; try { window.localStorage.setItem("shelldock.activePanel.v1", "1"); } catch {} return; } if (previous === PANEL_ID && active !== PANEL_ID) { try { window.localStorage.removeItem("shelldock.activePanel.v1"); } catch {} } previous = active; });
        }, "shelldock: remember active panel");
      }
      return { inject: ["slots", "layout"], apply, __test: { PANEL_ID, DEFAULT_SETTINGS, DEFAULT_LAYOUT, SETTINGS_META, TOOLS, TOOL_MIN, clamp, isActiveSession, shouldActivateNewTab, evaluateClose, solveGeometry, solvePanelHeights, normalizeBootstrap, recoveryNotices, readDismissedSettings, rememberDismissedSettings, normalizeLayoutWidths, reorderTabs, tabLabel, endpoint, commandTargetsFor, checkedCommandTargets, tabPresentation, quickEntries, hostMatches, searchTokens, sessionSearchMatches, SLOT_IDS, BLOCK_IDS, BLOCK_SLOTS, DEFAULT_SLOTS, LAYOUT_PRESETS, validSlots, normalizeSlots, matchPreset, moveBlock, sanitizeLayout, solveLayout, DOCK_STRIP_WIDTH, normalizePaneLayout, paneNodeIds, countPaneLeaves, activePaneOf, splitPaneLayout, removePaneLeaf, updateSplitLayout, equalizePaneLayout, movePaneLayout, paneMinimumExtent, nearestPaneInDirection } };
    },
  });
})();
