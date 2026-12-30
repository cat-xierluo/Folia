import { getAllWindows } from '@tauri-apps/api/window';
import { diagnosticLog, diagnosticRequestFor } from '../services/diagnosticLog';
import { useCallback, useEffect, useLayoutEffect, useReducer, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import type { OpenedFile } from '../types/document';
import { createEmptyFile } from '../types/document';
import { hasExternalConflict, type Tab, type EditorMode, type RightPanelMode } from '../types/session';
import { sessionReducer, bootstrapSessionForWindow, sessionForWindowClose, newTabId, needsRecovery } from './sessionReducer';
import { acceptTabTransfer, awaitTransferReceipt, clearSession, loadSession, savedWindowLabels, saveSession, storedSnapshot, TransferUnconfirmedError } from '../services/sessionStore';
import {
  closeTabWindow,
  onTabMergeBack,
  onWindowClosed,
  onSessionFullSync,
  onTabDropRequested,
  broadcastFullSync,
  detectCurrentWindowLabel,
  detectCurrentWindowTabIds,
  mergeBackTab,
  makeTabWindowLabel,
  syncWindowTabIds,
  tearOffTabToWindow,
  type TabMergeBackPayload,
  type TabTearOffPayload,
} from '../services/tabWindowService';
import type { ConfirmCloseResult } from '../components/ConfirmCloseDialog';

export interface CloseOptions {
  /**
   * 关闭 dirty 标签前的确认回调（Issue #68）。异步三选项：
   * - 'save'    → 调用 `onSave` 保存后继续关闭
   * - 'discard' → 放弃修改并继续关闭
   * - 'cancel'  → 取消本次关闭
   * 无此回调时直接关闭（不确认）。
   */
  confirmDirty?: (fileName: string) => Promise<ConfirmCloseResult>;
  /** 用户选「保存」时调用的保存逻辑（通常指向 AppLayout.handleSave，但需按指定 tab 落盘）。 */
  onSave?: (tabId: string) => Promise<boolean>;
}

/**
 * 多标签会话 hook。状态转换走纯函数 sessionReducer（已单测覆盖），
 * 本 hook 负责：初始化（启动恢复）、debounce 持久化草稿、派生 activeFile/editorMode 等。
 */
export function useSession(
  reopenLastFile = true,
  prepareTransfer?: (id: string) => boolean,
  flushEditor?: () => void,
  onRecoveredConflict?: (path: string) => void,
) {
  const [windowLabel] = useState(detectCurrentWindowLabel);
  const [state, dispatch] = useReducer(sessionReducer, undefined, () => {
    const initialTabIds = detectCurrentWindowTabIds();
    // 新窗口从专属快照读取，旧版移交只从主会话挑选 URL 指定的标签。
    const ownSnapshot = windowLabel !== 'main' && storedSnapshot(windowLabel) !== null;
    const loaded = loadSession(ownSnapshot ? windowLabel : 'main');
    if (windowLabel !== 'main' && !ownSnapshot) delete loaded.transferBackups;
    const ids = ownSnapshot && initialTabIds.length ? loaded.tabs.map((tab) => tab.id) : initialTabIds;
    return bootstrapSessionForWindow(loaded, windowLabel, ids, reopenLastFile);
  });

  // 始终持有最新 state，供卸载/关窗时的同步 flush 读取（避免闭包时效问题）。
  const stateRef = useRef(state);
  useLayoutEffect(() => { stateRef.current = state; }, [state]);

  const [persistFailedAt, setPersistFailedAt] = useState<number | null>(null);
  const closing = useRef(false);
  const recovered = useRef(new Map<string, string>());
  const transferring = useRef(new Map<string, Tab>());

  // 主窗口沿用 v1 键。每个独立窗口只写自己的快照，页面离开时也不能互相覆盖。
  const persist = useCallback((snapshot: typeof state, transferReceipt?: string, requireComplete = false) => {
    // 交接中的标签已从编辑区撤下，防抖和 pagehide 快照仍须保留它。
    const pending = Array.from(transferring.current.values()).filter((tab) =>
      !snapshot.tabs.some((item) => item.id === tab.id));
    const backup = pending.length
      ? { ...snapshot, transferBackups: [...(snapshot.transferBackups ?? []), ...pending] } : snapshot;
    const ok = saveSession(backup, windowLabel, { transferReceipt, requireComplete: requireComplete || pending.length > 0 });
    if (ok) {
      // 只有主窗口已保存合并结果，才能清理旧窗口的那一份。
      for (const [label, raw] of recovered.current) clearSession(label, raw);
      recovered.current.clear();
    }
    return ok;
  }, [windowLabel]);

  useEffect(() => {
    const timer = setTimeout(() => {
      if (!closing.current) setPersistFailedAt(persist(stateRef.current) ? null : Date.now());
    }, 800);
    return () => clearTimeout(timer);
  }, [state, persist]);

  useEffect(() => {
    const flush = () => { if (!closing.current) persist(stateRef.current); };
    window.addEventListener('pagehide', flush);
    window.addEventListener('beforeunload', flush);
    return () => {
      window.removeEventListener('pagehide', flush);
      window.removeEventListener('beforeunload', flush);
    };
  }, [persist]);

  // 先保存用户确认后的状态，再通知 Rust 关闭。失败返回时恢复正常持久化。
  const prepareWindowClose = useCallback((discarded: ReadonlyMap<string, OpenedFile>) => {
    if (transferring.current.size) return false;
    const snapshot = sessionForWindowClose(stateRef.current, discarded);
    if (!snapshot) return false;
    if (!persist(snapshot)) {
      setPersistFailedAt(Date.now());
      // 保留已有备份，禁止下一次启动用旧草稿覆盖刚保存或明确放弃的版本。
      if (storedSnapshot(windowLabel) !== null) return false;
    }
    closing.current = true;
    return true;
  }, [persist, windowLabel]);

  const cancelWindowClose = useCallback(() => {
    closing.current = false;
    setPersistFailedAt(persist(stateRef.current) ? null : Date.now());
  }, [persist]);

  // 另一窗口可能是唯一收到文件通知的一方。先使相同路径的在途操作失效，
  // 再接收标签，即使两份正文或冲突标志相同也不能遗漏这个信号。
  const noteConflict = useCallback((tab: Tab) => {
    if (tab.file.path && hasExternalConflict(tab)) onRecoveredConflict?.(tab.file.path);
  }, [onRecoveredConflict]);

  const recoverWindow = useCallback((label: string, remaining?: string[]) => {
    if (windowLabel !== 'main' || !label.startsWith('tab-window-')) return;
    const raw = storedSnapshot(label);
    if (raw === null || recovered.current.get(label) === raw) return;
    const snapshot = loadSession(label);
    const incoming = snapshot.tabs.filter((tab) => !tab.isPlaceholder && (
      needsRecovery(tab) || (remaining ? remaining.includes(tab.id) : reopenLastFile)
    ));
    if (incoming.length === 0 && !snapshot.transferBackups?.length) {
      clearSession(label, raw);
      return;
    }
    // 防止收到关闭通知后紧接着 pagehide，把合并前的状态写回并清掉唯一副本。
    flushEditor?.();
    incoming.forEach(noteConflict);
    flushSync(() => {
      if (snapshot.transferBackups?.length) dispatch({ type: 'holdTransferBackups', backups: snapshot.transferBackups });
      dispatch({
        type: 'windowClosed',
        remainingTabIds: incoming.map((tab) => tab.id),
        tabsById: Object.fromEntries(incoming.map((tab) => [tab.id, tab])),
      });
    });
    recovered.current.set(label, raw);
    if (!persist(stateRef.current)) setPersistFailedAt(Date.now());
  }, [persist, reopenLastFile, windowLabel, flushEditor, noteConflict]);

  // 异常退出没有 window:closed 事件。仅在有遗留快照时查询存活窗口，
  // 查询失败时保留快照，避免主窗口刷新时重复打开仍在编辑的标签。
  useEffect(() => {
    if (windowLabel !== 'main' || !('__TAURI_INTERNALS__' in window)) return;
    const labels = savedWindowLabels();
    if (!labels.length) return;
    let cancelled = false;
    void getAllWindows().then((windows) => {
      if (cancelled) return;
      const live = new Set(windows.map((win) => win.label));
      for (const label of labels) if (!live.has(label)) recoverWindow(label);
    }).catch(() => {});
    return () => { cancelled = true; };
  }, [windowLabel, recoverWindow]);

  // 同步撤下编辑入口，避免原生建窗或跨窗口发送期间有两个可写的同 ID 标签。
  // 发送失败时按原位置恢复，不能用旧的整窗状态覆盖其他标签的新输入。
  const transfer = useCallback(async (tab: Tab, send: () => Promise<void>, closeIfEmpty: boolean) => {
    const current = stateRef.current;
    const index = current.tabs.indexOf(tab);
    if (index < 0 || transferring.current.has(tab.id) || closing.current) return false;
    if (!tab.draftPersisted && tab.file.path && !tab.file.content && tab.file.fileType !== 'docx') return false;
    // 先将原稿存为不自动打开的备份。即使交接时刷新页面，也不会恢复第二个可写原件。
    transferring.current.set(tab.id, tab);
    if (closeIfEmpty && !persist({ ...current, tabs: current.tabs.filter((t) => t !== tab) }, undefined, true)) {
      transferring.current.delete(tab.id);
      setPersistFailedAt(Date.now());
      return false;
    }
    flushSync(() => dispatch({ type: 'removeTabById', id: tab.id }));
    const placeholderId = current.tabs.length === 1 ? stateRef.current.activeTabId : undefined;
    try {
      await send();
    } catch (error) {
      if (error instanceof TransferUnconfirmedError) {
        flushSync(() => dispatch({ type: 'holdTransferBackups', backups: [tab] }));
        return false;
      }
      flushSync(() => dispatch({
        type: 'restoreTransfer', tab, index, active: current.activeTabId === tab.id, placeholderId,
      }));
      console.warn('useSession: transfer failed', error);
      return false;
    } finally {
      transferring.current.delete(tab.id);
    }
    const next = stateRef.current;
    if (!persist(next)) {
      setPersistFailedAt(Date.now());
      return true; // 目标已经落盘，保留源窗口供用户处理其余未备份的标签。
    }
    if (closeIfEmpty && windowLabel !== 'main' && !transferring.current.size && next.tabs.length === 1
      && next.tabs[0].id === placeholderId && next.tabs[0].isPlaceholder && !next.tabs[0].file.dirty) {
      await closeTabWindow(windowLabel);
    }
    return true;
  }, [persist, windowLabel]);

  const transferToWindow = useCallback((tab: Tab, targetLabel: string) => {
    if (targetLabel === windowLabel) return Promise.resolve(false);
    const ticket = { id: newTabId(), expiresAt: Date.now() + 4000 };
    return transfer(tab, () => awaitTransferReceipt(targetLabel, ticket, () => mergeBackTab({
      tabId: tab.id, sourceLabel: windowLabel, targetLabel, dirty: tab.file.dirty, tab, transfer: ticket,
    })), true);
  }, [transfer, windowLabel]);

  // ISS-164：跨窗口事件订阅 → 本地 reducer dispatch。
  // - 主窗口：接收 window:closed / tab:merge-back 把 tab 收回。
  // - 独立窗口：接收 tab:tear-off / tab:merge-back 同步本地 session。
  useEffect(() => {
    const isMain = windowLabel === 'main';
    // ISS-199:tab 快照移入各 handler 经 stateRef 现算(而非闭包捕获 state.tabs),
    // 让本 effect 依赖收敛为 []——原 [state.tabs] 依赖令打字每键都 unlisten +
    // 重新 listen,监听空窗期可能丢 window:closed / tab:merge-back 事件。
    const liveTabsById = () => Object.fromEntries(stateRef.current.tabs.map((t) => [t.id, t] as const));

    const unlistens: Array<() => void> = [];

    // 主窗口：合并被撕回主窗口的 tab。
    unlistens.push(onTabMergeBack((payload: TabMergeBackPayload) => {
      if (payload.targetLabel !== windowLabel || closing.current) return;
      // 优先用 payload 携带的 tab 数据；缺失时尝试本地缓存；都没有则放弃。
      const incoming = payload.tab ?? liveTabsById()[payload.tabId];
      if (!incoming || incoming.id !== payload.tabId) return;
      const ticket = payload.transfer;
      const accept = () => {
        if (closing.current || transferring.current.has(incoming.id)
          || stateRef.current.tabs.some((tab) => tab.id === incoming.id)) return false;
        flushEditor?.();
        const action = { type: 'receiveTab' as const, tab: incoming };
        // 先完整保存目标会话，再开放编辑。配额不足时让源窗口恢复原稿。
        if (ticket && !persist(sessionReducer(stateRef.current, action), ticket.id)) {
          setPersistFailedAt(Date.now());
          return false;
        }
        noteConflict(incoming);
        flushSync(() => dispatch(action));
        return true;
      };
      if (!ticket) {
        accept(); // 兼容旧版事件。
      } else if (typeof ticket.id === 'string' && ticket.id && Number.isFinite(ticket.expiresAt)) {
        void acceptTabTransfer(ticket, accept).catch((error) => {
          console.warn('useSession: transfer not acknowledged', error);
        });
      }
    }));

    // 主窗口：被独立窗口关闭时回收残余 tab。
    unlistens.push(onWindowClosed((payload) => {
      recoverWindow(payload.label, payload.remainingTabIds);
    }));

    // 主窗口：响应独立窗口的 full-sync 请求，回传 session 快照（DEC-102 兜底）。
    unlistens.push(onSessionFullSync((payload) => {
      if (!isMain) return;
      if (payload.requester === windowLabel) return;
      void broadcastFullSync({ requester: windowLabel, session: stateRef.current });
    }));

    // 任意窗口：drop 到本窗口 tab bar 时，本窗口发出 drop-requested 信号给源；
    // 源窗口收 signal 后由 useTabWindowSync / useSession 触发 merge-back。
    // 这里只 listen 即可：源窗口要触发 merge-back，得在本地找到 tab 后主动 emit tab:merge-back。
    // 由于 tab 数据在源窗口，源窗口收到 drop-requested 后应立即调用 mergeBackTabById。
    unlistens.push(onTabDropRequested(async (payload) => {
      // 只处理「我作为源窗口被请求合并」的情况。
      if (payload.sourceLabel !== windowLabel) return;
      if (prepareTransfer && !prepareTransfer(payload.tabId)) return;
      const cached = liveTabsById()[payload.tabId];
      if (!cached) {
        console.warn('useSession: drop-requested for unknown tab', payload.tabId);
        return;
      }
      await transferToWindow(cached, payload.targetLabel);
    }));

    return () => {
      for (const fn of unlistens) fn();
    };
    // ISS-199:[] —— 监听器经 stateRef 读最新 state,不随每键编辑重绑。
  }, [windowLabel, recoverWindow, prepareTransfer, transferToWindow, persist, flushEditor, noteConflict]);

  // ISS-164：独立窗口关窗前同步 tab 列表给 Rust，便于关闭时 emit 准确 remainingTabIds。
  const lastSyncedIds = useRef<string[]>([]);
  useEffect(() => {
    if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
    if (windowLabel === 'main') return;
    const previous = lastSyncedIds.current;
    if (previous.length === state.tabs.length && state.tabs.every((tab, i) => tab.id === previous[i])) return;
    lastSyncedIds.current = state.tabs.map((t) => t.id);
    void syncWindowTabIds(windowLabel, lastSyncedIds.current);
  }, [state.tabs, windowLabel]);

  const activeTab = state.tabs.find((t) => t.id === state.activeTabId) ?? state.tabs[0];
  const activeFile = activeTab?.file ?? createEmptyFile();

  const loggedFiles = useRef(new Map<string, OpenedFile>());
  useEffect(() => {
    for (const tab of state.tabs) {
      if (loggedFiles.current.get(tab.id) !== tab.file) {
        diagnosticLog.record('file-applied', { tabId: tab.id, request: diagnosticRequestFor(tab.file) });
      }
    }
    loggedFiles.current = new Map(state.tabs.map((tab) => [tab.id, tab.file]));
  }, [state.tabs]);

  const activeReadRequest = activeTab ? diagnosticRequestFor(activeTab.file) : undefined;
  useEffect(() => {
    diagnosticLog.record('tab-active', { tabId: activeTab?.id, request: activeReadRequest });
  }, [activeTab?.id, activeReadRequest]);

  const openInNewTab = useCallback((file: OpenedFile) => {
    diagnosticLog.record('tab-open', { request: diagnosticRequestFor(file) });
    dispatch({ type: 'openInNewTab', file });
    dispatch({ type: 'recordRecentFile', file });
  }, []);

  const newDraft = useCallback(() => {
    diagnosticLog.record('tab-open');
    dispatch({ type: 'newDraft' });
  }, []);

  // ISS-88：TabBar「+」专用——新增占位标签（欢迎页状态）；空占位无 path，不记录最近文件。
  const newBlankTab = useCallback(() => {
    dispatch({ type: 'newBlankTab' });
  }, []);

  const switchTab = useCallback((id: string) => {
    dispatch({ type: 'switchTab', id });
  }, []);

  const updateFile = useCallback((id: string, updater: (file: OpenedFile) => OpenedFile) => {
    dispatch({ type: 'updateFile', id, updater });
  }, []);

  const replaceFileIfUnchanged = useCallback((id: string, expected: OpenedFile, file: OpenedFile) => {
    diagnosticLog.record('file-result', { tabId: id, request: diagnosticRequestFor(file) });
    dispatch({ type: 'replaceFileIfUnchanged', id, expected, file });
  }, []);

  const updateActiveFile = useCallback((updater: (f: OpenedFile) => OpenedFile) => {
    dispatch({ type: 'updateActiveFile', updater });
  }, []);

  const updateActiveTabMeta = useCallback(
    (meta: Partial<Pick<Tab, 'editorMode' | 'rightPanelMode'>>) => {
      dispatch({ type: 'updateActiveTabMeta', meta });
    },
    []
  );

  const recordRecentFile = useCallback((file: OpenedFile) => {
    dispatch({ type: 'recordRecentFile', file });
  }, []);

  const removeRecentFile = useCallback((path: string) => {
    dispatch({ type: 'removeRecentFile', path });
  }, []);

  const clearRecentFiles = useCallback(() => {
    dispatch({ type: 'clearRecentFiles' });
  }, []);

  const closeOthers = useCallback((id: string) => { dispatch({ type: 'closeOthers', id }); }, []);
  const closeToRight = useCallback((id: string) => { dispatch({ type: 'closeToRight', id }); }, []);
  const closeAll = useCallback(() => { dispatch({ type: 'closeAll' }); }, []);

  const markPathInvalid = useCallback((id: string) => {
    dispatch({ type: 'markPathInvalid', id });
  }, []);

  const setExternalChange = useCallback((id: string, path: string, status: NonNullable<Tab['autoSaveGuard']>) => {
    dispatch({ type: 'setExternalChange', id, path, status });
  }, []);

  const closeTab = useCallback(
    async (id: string, options?: CloseOptions) => {
      const tab = stateRef.current.tabs.find((t) => t.id === id);
      if (!tab) return true;
      if (tab.file.dirty && options?.confirmDirty) {
        const result = await options.confirmDirty(tab.file.name);
        // await 期间该 tab 可能已被关闭/切换，用最新 state 复核存在性，避免误关他页。
        const current = stateRef.current.tabs.find((t) => t.id === id);
        if (!current || (result === 'discard' && current.file !== tab.file)) return false;
        if (result === 'cancel') return false;
        if (result === 'save') {
          if (!(await options.onSave?.(id))) return false;
          // 保存后再次复核：保存若失败或 tab 被移除，则放弃关闭。
          if (!stateRef.current.tabs.some((t) => t.id === id && !t.file.dirty)) return false;
        }
        // 'discard' → 直接关闭。
      }
      dispatch({ type: 'closeTab', id, confirmed: true });
      return true;
    },
    []
  );

  // DEC-111：drag 到空白处时调用，撕出当前 tab 到新独立窗口。
  // 与原 ISS-164 tearOffTab 流程一致，但去掉了 dirty 确认——浏览器范式下
  // tear-off 不强制弹 confirm（Chrome / Safari 都不弹），由用户自行保存。
  const tearOffViaDrag = useCallback(
    async (id: string) => {
      if (prepareTransfer && !prepareTransfer(id)) return false;
      const current = stateRef.current;
      const tab = current.tabs.find((t) => t.id === id);
      if (!tab) return false;
      const label = makeTabWindowLabel(id, windowLabel);
      const payload: TabTearOffPayload = { tabId: id, sourceLabel: windowLabel, dirty: tab.file.dirty };
      // 先给目标窗口一份完整快照。不能让主窗口下一次防抖先于子窗口启动而删除待移交正文。
      if (storedSnapshot(label) !== null || !saveSession({ recentFiles: current.recentFiles, tabs: [tab], activeTabId: id }, label)) {
        setPersistFailedAt(Date.now());
        return false;
      }
      const staged = storedSnapshot(label);
      const sent = await transfer(tab, () => tearOffTabToWindow(payload), false);
      if (!sent && staged !== null) clearSession(label, staged);
      return sent;
    },
    [windowLabel, prepareTransfer, transfer]
  );

  // ISS-164：把当前 tab 拖回主窗口（独立窗口调用）。
  const mergeBackTabById = useCallback(
    async (id: string, options?: CloseOptions) => {
      const tab = stateRef.current.tabs.find((t) => t.id === id);
      if (!tab) return false;
      if (tab.file.dirty && options?.confirmDirty) {
        const result = await options.confirmDirty(tab.file.name);
        if (result === 'cancel') return false;
        if (result === 'save' && !(await options.onSave?.(id))) return false;
        // 保存 / 弹框期间 tab 可能已变，用最新 state 取最新快照。
      }

      // 重新读取 tab 快照：上面 await 后原 tab 引用可能已过期。
      if (prepareTransfer && !prepareTransfer(id)) return false;
      const current = stateRef.current.tabs.find((t) => t.id === id);
      if (!current) return false;
      return transferToWindow(current, 'main');
    },
    [prepareTransfer, transferToWindow]
  );

  return {
    tabs: state.tabs,
    activeTabId: state.activeTabId,
    activeTab,
    activeFile,
    recentFiles: state.recentFiles,
    editorMode: (activeTab?.editorMode ?? 'wysiwyg') as EditorMode,
    rightPanelMode: (activeTab?.rightPanelMode ?? 'none') as RightPanelMode,
    showHomePage: activeTab?.isPlaceholder ?? false,
    transferBackup: state.transferBackups?.[0],
    openTransferCopy: (backup: Tab, file: OpenedFile) => {
      flushEditor?.();
      dispatch({ type: 'openTransferCopy', backup, file });
    },
    // 最近一次会话持久化失败的时间戳（null = 正常）。StatusBar 据此提示 ISS-198。
    persistFailedAt,
    openInNewTab,
    newDraft,
    newBlankTab,
    switchTab,
    closeTab,
    prepareWindowClose,
    cancelWindowClose,
    closeOthers,
    closeToRight,
    closeAll,
    markPathInvalid,
    setExternalChange,
    updateActiveFile,
    replaceFileIfUnchanged,
    updateFile,
    updateActiveTabMeta,
    recordRecentFile,
    removeRecentFile,
    clearRecentFiles,
    // ISS-164 tear-off / merge-back
    // tearOffViaDrag 是 DEC-111「drag 到空白处创建新窗口」的入口；
    // mergeBackTab 走 drag merge-back 主路径。
    tearOffViaDrag,
    mergeBackTab: mergeBackTabById,
  };
}
