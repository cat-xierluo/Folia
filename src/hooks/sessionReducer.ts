import type { OpenedFile } from '../types/document';
import { createEmptyFile } from '../types/document';
import type { SessionState, Tab, RecentFileEntry } from '../types/session';
import { hasExternalConflict, MAX_TABS, MAX_RECENT_FILES } from '../types/session';

/** 生成稳定唯一 tab id。优先 crypto.randomUUID，无则退化为时间戳+随机。 */
export function newTabId(): string {
  return globalThis.crypto?.randomUUID?.() ?? `tab-${Date.now()}-${Math.random()}`;
}

export function makeTabFromFile(file: OpenedFile, isPlaceholder = false): Tab {
  return { id: newTabId(), file, editorMode: 'wysiwyg', rightPanelMode: 'none', draftPersisted: true, isPlaceholder };
}

// 新标签优先保留发起者，但仍可淘汰没有待恢复内容的发起者。
function trimTabs(tabs: Tab[], newId: string, originId?: string): Tab[] {
  while (tabs.length > MAX_TABS) {
    const eligible = (tab: Tab) => tab.id !== newId && !needsRecovery(tab);
    let index = tabs.findIndex((tab) => eligible(tab) && tab.id !== originId);
    if (index === -1) index = tabs.findIndex(eligible);
    if (index === -1) break;
    tabs = tabs.filter((_, i) => i !== index);
  }
  return tabs;
}

function withUpdatedFile(tab: Tab, file: OpenedFile): Tab {
  const updated = { ...tab, file };
  if (file.path) delete updated.originTabId;
  return updated;
}

// 接管干净快照时也可能错过交接期间的修改。首次自动保存前核对磁盘，
// 仅保留路径的标签则由激活时的重读恢复。新窗口再次提示已知冲突。
function guardRestoredTab(tab: Tab): Tab {
  if (!tab.file.path || tab.file.fileType === 'docx') return tab;
  if (tab.autoSaveGuard === 'dismissed') return { ...tab, autoSaveGuard: 'conflict' };
  if (tab.autoSaveGuard === 'conflict' || tab.autoSaveGuard === 'verify') return tab;
  if (tab.draftPersisted || tab.file.dirty || tab.file.content) {
    return { ...tab, autoSaveGuard: 'verify' };
  }
  return tab;
}

// 撤销到保存基线时 dirty 会变回 false，但原件可能已在外部被替换。
export function needsRecovery(tab: Tab): boolean {
  return tab.file.dirty || hasExternalConflict(tab) || (!tab.file.path && tab.file.content.length > 0);
}

// 两个窗口可能只有一方收到了磁盘通知。同 ID 的旧备份继承冲突，其他同路径
// 标签可能已有较新的基线，先核对再决定能否自动写入。
function protectReceivingTabs(current: Tab[], incoming: Tab[]): Tab[] {
  const unresolved = incoming.filter((tab) => tab.file.path && hasExternalConflict(tab));
  if (!unresolved.length) return current;
  return current.map((tab) => {
    if (tab.file.fileType === 'docx' || tab.autoSaveGuard === 'conflict') return tab;
    if (unresolved.some((other) => other.id === tab.id && other.file.path === tab.file.path)) {
      return { ...tab, autoSaveGuard: 'conflict' };
    }
    // 重复回收也换一份标签快照。旧核对可能仍在途，自动保存须为新通知重新调度。
    if (tab.autoSaveGuard !== 'dismissed' && unresolved.some((other) => other.file.path === tab.file.path)) {
      return { ...tab, autoSaveGuard: 'verify' };
    }
    return tab;
  });
}

function detachedCopy(source: Tab, file: OpenedFile): Tab {
  const copy = makeTabFromFile(file.fileType === 'docx' ? file : {
    ...file, resourceBasePath: file.path || file.resourceBasePath, path: '', lastSavedContent: '',
    dirty: true, name: file.name.replace(/(\.[^.]*)?$/, ' (2)$1'),
  });
  return { ...copy, editorMode: source.editorMode, rightPanelMode: source.rightPanelMode };
}

/** 启动引导：有持久化 tabs 则恢复（修正失效的 activeTabId），否则给一个空占位标签保证编辑器可用。 */
export function bootstrapSession(loaded: SessionState): SessionState {
  if (loaded.tabs.length > 0) {
    const activeId = loaded.tabs.some((t) => t.id === loaded.activeTabId) ? loaded.activeTabId : loaded.tabs[0].id;
    return { ...loaded, activeTabId: activeId };
  }
  const placeholder = makeTabFromFile(createEmptyFile(), true);
  return { ...loaded, tabs: [placeholder], activeTabId: placeholder.id };
}

// 用户明确放弃的无路径草稿不再恢复。有原件时只留路径，避免恢复被放弃的正文。
// 确认期间有新增修改则中止本次关闭，不能把尚未确认的新内容一起丢掉。
export function sessionForWindowClose(
  state: SessionState,
  discarded: ReadonlyMap<string, OpenedFile>,
): SessionState | null {
  const tabs: Tab[] = [];
  for (const tab of state.tabs) {
    if (!tab.file.dirty) {
      tabs.push(tab);
      continue;
    }
    if (discarded.get(tab.id) !== tab.file) return null;
    if (tab.file.path && !tab.pathInvalid) {
      const discardedTab = { ...tab, draftPersisted: false, file: { ...tab.file, content: '', lastSavedContent: '', dirty: false } };
      delete discardedTab.autoSaveGuard;
      tabs.push(discardedTab);
    }
  }
  const activeTabId = tabs.some((t) => t.id === state.activeTabId) ? state.activeTabId : tabs[0]?.id ?? '';
  return { ...state, tabs, activeTabId };
}

export function bootstrapSessionForWindow(
  loaded: SessionState,
  windowLabel = 'main',
  initialTabIds: string[] = [],
  reopenLastFile = true,
): SessionState {
  // 重启偏好只作用于主窗口。tab-window 是运行中的显式移交，必须保留目标标签。
  // tab-window 必须显式传入 tabIds；空数组
  // 或全部失配都走占位 tab 分支（下方 `tabs.length === 0` 处理），不泄漏
  // 主 session 到独立窗口（ISS-170 review follow-up：tab-window URL 缺
  // tabIds 时不能让独立窗口意外展示主窗口整套标签）。
  if (windowLabel === 'main') {
    // 关闭恢复时仍保留未保存内容，不能因下一次 debounce 持久化而丢掉草稿。
    // 无路径但有内容的旧会话也保留，即便旧数据未正确标 dirty。
    const tabs = reopenLastFile ? loaded.tabs : loaded.tabs.filter(needsRecovery);
    return bootstrapSession({ ...loaded, tabs: tabs.map(guardRestoredTab) });
  }

  const wanted = new Set(initialTabIds);
  const tabs = loaded.tabs.filter((tab) => wanted.has(tab.id)).map(guardRestoredTab);
  if (tabs.length === 0) {
    return bootstrapSession({ ...loaded, tabs: [], activeTabId: '' });
  }

  const activeTabId = tabs.some((tab) => tab.id === loaded.activeTabId) ? loaded.activeTabId : tabs[0].id;
  return { ...loaded, tabs, activeTabId };
}

export type SessionAction =
  | { type: 'openInNewTab'; file: OpenedFile }
  | { type: 'newDraft' }
  // ISS-88：TabBar「+」专用——新增一个占位标签（欢迎页状态），不携带文件。
  | { type: 'newBlankTab' }
  | { type: 'switchTab'; id: string }
  | { type: 'closeTab'; id: string; confirmed: boolean }
  | { type: 'closeOthers'; id: string }
  | { type: 'closeToRight'; id: string }
  | { type: 'closeAll' }
  | { type: 'updateFile'; id: string; updater: (f: OpenedFile) => OpenedFile }
  | { type: 'replaceFileIfUnchanged'; id: string; expected: OpenedFile; file: OpenedFile }
  | { type: 'updateActiveFile'; updater: (f: OpenedFile) => OpenedFile }
  | { type: 'updateActiveTabMeta'; meta: Partial<Pick<Tab, 'editorMode' | 'rightPanelMode'>> }
  | { type: 'recordRecentFile'; file: OpenedFile }
  | { type: 'removeRecentFile'; path: string }
  | { type: 'clearRecentFiles' }
  | { type: 'markPathInvalid'; id: string }
  | { type: 'setExternalChange'; id: string; path: string; status: NonNullable<Tab['autoSaveGuard']> }
  // ISS-164 tear-off tab 多窗口支持（DEC-102）：
  // - `removeTabById` 强制移除（tear-off / merge-back 后调用）。
  // - `receiveTab` 把其他窗口移交过来的 tab 加回本地；merge-back 的目标窗口使用。
  // - `windowClosed` 收回该窗口残余 tabIds（直接 add 回本地）。
  // DEC-110：`tearOffTab` action 已删除（仅是占位 no-op，未被任何 UI 调用）。
  | { type: 'removeTabById'; id: string }
  | { type: 'restoreTransfer'; tab: Tab; index: number; active: boolean; placeholderId?: string }
  | { type: 'holdTransferBackups'; backups: Tab[] }
  | { type: 'openTransferCopy'; backup: Tab; file: OpenedFile }
  | { type: 'receiveTab'; tab: Tab }
  | { type: 'windowClosed'; remainingTabIds: string[]; tabsById: Record<string, Tab> };

export function sessionReducer(state: SessionState, action: SessionAction): SessionState {
  switch (action.type) {
    case 'newDraft':
    case 'openInNewTab': {
      const active = state.tabs.find((t) => t.id === state.activeTabId);
      // 干净欢迎页被消费时，草稿继承欢迎页的来源，不指向被替换的占位标签。
      const replaceActivePlaceholder = !!active?.isPlaceholder && !needsRecovery(active);
      const isNewDraft = action.type === 'newDraft';
      const originId = isNewDraft ? (replaceActivePlaceholder ? active.originTabId : active?.id) : undefined;
      const newTab = makeTabFromFile(isNewDraft ? createEmptyFile() : action.file);
      if (originId) newTab.originTabId = originId;
      const tabs = replaceActivePlaceholder
        ? state.tabs.map((t) => (t.id === state.activeTabId ? newTab : t))
        : [...state.tabs, newTab];
      return { ...state, tabs: trimTabs(tabs, newTab.id, originId), activeTabId: newTab.id };
    }
    case 'newBlankTab': {
      const placeholder = makeTabFromFile(createEmptyFile(), true);
      const originId = state.tabs.find((tab) => tab.id === state.activeTabId)?.id;
      if (originId) placeholder.originTabId = originId;
      return { ...state, tabs: trimTabs([...state.tabs, placeholder], placeholder.id, originId), activeTabId: placeholder.id };
    }
    case 'switchTab':
      return state.tabs.some((t) => t.id === action.id) ? { ...state, activeTabId: action.id } : state;
    case 'closeTab': {
      const tab = state.tabs.find((t) => t.id === action.id);
      if (!tab) return state;
      if (tab.file.dirty && !action.confirmed) return state;
      const tabs = state.tabs.filter((t) => t.id !== action.id);
      if (tabs.length === 0) {
        const placeholder = makeTabFromFile(createEmptyFile(), true);
        return { ...state, tabs: [placeholder], activeTabId: placeholder.id };
      }
      if (state.activeTabId !== action.id) return { ...state, tabs };
      const origin = !tab.file.path && tab.originTabId ? tabs.find((t) => t.id === tab.originTabId) : undefined;
      return { ...state, tabs, activeTabId: origin?.id ?? tabs[tabs.length - 1].id };
    }
    case 'closeOthers': {
      // 目标不存在时不变（防止菜单期间标签被删导致空 tabs + 幽灵 activeTabId，I-1）。
      if (!state.tabs.some((t) => t.id === action.id)) return state;
      const tabs = state.tabs.filter((t) => t.id === action.id || needsRecovery(t));
      if (tabs.length === state.tabs.length) return state;
      return { ...state, tabs, activeTabId: action.id };
    }
    case 'closeToRight': {
      const idIndex = state.tabs.findIndex((t) => t.id === action.id);
      if (idIndex === -1) return state;
      const tabs = state.tabs.filter((t, i) => i <= idIndex || needsRecovery(t));
      if (tabs.length === state.tabs.length) return state;
      return { ...state, tabs, activeTabId: action.id };
    }
    case 'closeAll': {
      const kept = state.tabs.filter(needsRecovery);
      if (kept.length > 0) {
        const keepActive = kept.some((t) => t.id === state.activeTabId) ? state.activeTabId : kept[0].id;
        return { ...state, tabs: kept, activeTabId: keepActive };
      }
      const placeholder = makeTabFromFile(createEmptyFile(), true);
      return { ...state, tabs: [placeholder], activeTabId: placeholder.id };
    }
    case 'updateFile': {
      if (state.activeTabId !== action.id) return state;
      return { ...state, tabs: state.tabs.map((tab) => tab.id === action.id ? withUpdatedFile(tab, action.updater(tab.file)) : tab) };
    }
    case 'replaceFileIfUnchanged': {
      // IO 结果只能回填启动时的标签/快照；关闭、编辑或更早的完成已改变快照时丢弃。
      const target = state.tabs.find((tab) => tab.id === action.id);
      if (!target || target.file !== action.expected || action.file === action.expected) return state;
      // 读回空文件也已完成恢复。另存成功后新路径有效，不能沿用旧路径的失败标记。
      const restored = { ...withUpdatedFile(target, action.file), draftPersisted: true };
      delete restored.pathInvalid;
      // 仅在保存或重读的原快照仍匹配、确实采用结果时解除保护。
      delete restored.autoSaveGuard;
      return { ...state, tabs: state.tabs.map((tab) => tab === target ? restored : tab) };
    }
    case 'setExternalChange': {
      const target = state.tabs.find((tab) => tab.id === action.id && tab.file.path === action.path);
      if (!target || target.autoSaveGuard === action.status) return state;
      if (action.status === 'verify' && target.autoSaveGuard) return state;
      if (action.status === 'dismissed' && target.autoSaveGuard !== 'conflict') return state;
      return { ...state, tabs: state.tabs.map((tab) =>
        tab === target ? { ...tab, autoSaveGuard: action.status } : tab) };
    }
    case 'updateActiveFile':
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === state.activeTabId ? withUpdatedFile(t, action.updater(t.file)) : t)),
      };
    case 'updateActiveTabMeta':
      return {
        ...state,
        tabs: state.tabs.map((t) => (t.id === state.activeTabId ? { ...t, ...action.meta } : t)),
      };
    case 'recordRecentFile': {
      if (!action.file.path) return state;
      const entry: RecentFileEntry = { path: action.file.path, name: action.file.name, openedAt: Date.now() };
      const filtered = state.recentFiles.filter((r) => r.path !== entry.path);
      return { ...state, recentFiles: [entry, ...filtered].slice(0, MAX_RECENT_FILES) };
    }
    case 'removeRecentFile':
      return { ...state, recentFiles: state.recentFiles.filter((r) => r.path !== action.path) };
    case 'clearRecentFiles':
      return { ...state, recentFiles: [] };
    case 'markPathInvalid':
      if (!state.tabs.some((t) => t.id === action.id && !t.pathInvalid)) return state;
      return { ...state, tabs: state.tabs.map((t) => (t.id === action.id ? { ...t, pathInvalid: true } : t)) };
    // ──────── ISS-164 tear-off tab / merge-back tab ────────
    // DEC-110：`tearOffTab` reducer case 已删除（no-op 占位，无 UI dispatch 该 action）。
    case 'removeTabById': {
      const tabs = state.tabs.filter((t) => t.id !== action.id);
      if (tabs.length === state.tabs.length) return state;
      if (tabs.length === 0) {
        const placeholder = makeTabFromFile(createEmptyFile(), true);
        return { ...state, tabs: [placeholder], activeTabId: placeholder.id };
      }
      const activeTabId = state.activeTabId === action.id ? tabs[tabs.length - 1].id : state.activeTabId;
      return { ...state, tabs, activeTabId };
    }
    case 'restoreTransfer': {
      // 只还原本次交接的标签，不回滚等待期间对其他标签的编辑。
      if (state.tabs.some((t) => t.id === action.tab.id)) return state;
      const tabs = state.tabs.filter((t) => t.id !== action.placeholderId || !t.isPlaceholder || t.file.dirty);
      tabs.splice(action.index, 0, guardRestoredTab(action.tab));
      const activeTabId = action.active || !tabs.some((t) => t.id === state.activeTabId)
        ? action.tab.id : state.activeTabId;
      return { ...state, tabs, activeTabId };
    }
    case 'holdTransferBackups': {
      const backups = state.transferBackups ?? [];
      const incoming = action.backups.filter((tab) => !backups.some((item) =>
        item.id === tab.id && item.file.path === tab.file.path && item.file.content === tab.file.content));
      return incoming.length ? { ...state, transferBackups: [...backups, ...incoming] } : state;
    }
    case 'openTransferCopy': {
      const { backup, file } = action;
      if (!state.transferBackups?.includes(backup)) return state;
      // 只有用户主动打开备份时才恢复编辑。分配新标签，禁止保存回另一窗口的原路径。
      const tab = detachedCopy(backup, file);
      const tabs = state.tabs.filter((t) => t.id !== state.activeTabId || !t.isPlaceholder || t.file.dirty);
      return {
        ...state, tabs: [...tabs, tab], activeTabId: tab.id,
        transferBackups: state.transferBackups.filter((t) => t !== backup),
      };
    }
    case 'receiveTab': {
      // 收到其他窗口移交的 tab。已存在（id 碰撞）时直接 ignore，避免重复。
      if (state.tabs.some((t) => t.id === action.tab.id)) return state;
      const kept = protectReceivingTabs(state.tabs, [action.tab]);
      return { ...state, tabs: [...kept, guardRestoredTab(action.tab)], activeTabId: action.tab.id };
    }
    case 'windowClosed': {
      // 收回独立窗口残余标签。异常退出发生在移交前后时，主窗口也可能留有同 ID 旧备份。
      if (action.remainingTabIds.length === 0) return state;
      const newTabs: Tab[] = [];
      const incoming = action.remainingTabIds.map((id) => action.tabsById[id]).filter(Boolean);
      const kept = protectReceivingTabs(state.tabs, incoming);
      for (const cached of incoming) {
        const existing = state.tabs.find((t) => t.id === cached.id);
        if (!existing) {
          newTabs.push(guardRestoredTab(cached));
          continue;
        }
        const file = cached.file;
        if (file.fileType === 'docx' || !needsRecovery(cached)) continue;
        if (existing.file.content === file.content && existing.file.path === file.path) continue;
        // 两个版本没有可靠的先后顺序。保留原标签，另开无路径副本，避免自动写回同一路径。
        newTabs.push(detachedCopy(cached, file));
      }
      if (newTabs.length === 0 && kept === state.tabs) return state;
      return { ...state, tabs: [...kept, ...newTabs], activeTabId: newTabs[0]?.id ?? state.activeTabId };
    }
    default:
      return state;
  }
}
