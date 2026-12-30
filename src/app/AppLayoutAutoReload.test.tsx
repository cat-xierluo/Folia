// @vitest-environment jsdom
import { act, useCallback, useReducer } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLayout } from './AppLayout';
import { sessionReducer, type SessionAction } from '../hooks/sessionReducer';
import { __resetFileWatchServiceForTests } from '../services/fileWatchService';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const tauriWindowMock = vi.hoisted(() => ({
  onDragDropEvent: vi.fn().mockResolvedValue(vi.fn()),
  setTitle: vi.fn().mockResolvedValue(undefined),
}));

const tauriCoreMock = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const tauriEventMock = vi.hoisted(() => ({
  listen: vi.fn().mockResolvedValue(vi.fn()),
}));

const updateServiceMock = vi.hoisted(() => ({
  checkForAppUpdate: vi.fn<() => Promise<{ status: 'latest' }>>().mockResolvedValue({ status: 'latest' }),
  downloadAppUpdate: vi.fn(),
  installDownloadedAppUpdate: vi.fn(),
}));

const fileServiceMock = vi.hoisted(() => ({
  openFile: vi.fn().mockResolvedValue(null),
  openPath: vi.fn(),
  matchesDiskVersion: vi.fn(),
  saveFile: vi.fn(),
  saveFileAs: vi.fn(),
  isAlreadyNotifiedFileError: vi.fn(() => true),
}));

// ISS-210:mock persist 服务,观测 autosave 是否真的调用它(而非仅透传)。
const persistMock = vi.hoisted(() => ({
  persistPendingImageAssets: vi.fn(),
  replaceBlobUrlsWithRelativePaths: vi.fn(
    (content: string, replacements: Array<{ objectUrl: string; relativePath: string }>) => {
      let next = content;
      for (const r of replacements) next = next.replaceAll(r.objectUrl, r.relativePath);
      return next;
    },
  ),
}));

// 测试替身：useSession 返回受控 session 状态。
// 通过可变 state 对象驱动：测试中调用 sessionState.activate(path, dirty) 切 tab。
import type { OpenedFile } from '../types/document';
import type { Tab } from '../types/session';

type SessionApi = {
  tabs: Tab[];
  activeTabId: string;
  activeTab: Tab | undefined;
  activeFile: OpenedFile;
  recentFiles: unknown[];
  editorMode: 'wysiwyg' | 'source';
  rightPanelMode: 'none' | 'word' | 'wechat';
  showHomePage: boolean;
  openInNewTab: (file: OpenedFile) => void;
  newBlankTab: () => void;
  switchTab: (id: string) => void;
  closeTab: (id: string) => Promise<boolean>;
  closeOthers: (id: string) => void;
  closeToRight: (id: string) => void;
  closeAll: () => void;
  markPathInvalid: (id: string) => void;
  setExternalChange: (id: string, path: string, status: NonNullable<Tab['autoSaveGuard']>) => void;
  updateFile: (id: string, updater: (file: OpenedFile) => OpenedFile) => void;
  replaceFileIfUnchanged: (id: string, expected: OpenedFile, file: OpenedFile) => void;
  updateActiveFile: (updater: (file: OpenedFile) => OpenedFile) => void;
  updateActiveTabMeta: ReturnType<typeof vi.fn>;
  recordRecentFile: (file: OpenedFile) => void;
  removeRecentFile: (path: string) => void;
  clearRecentFiles: () => void;
  tearOffViaDrag: (id: string) => Promise<boolean>;
  mergeBackTab: (id: string) => Promise<boolean>;
};

const sessionState: {
  tabs: Tab[];
  activeTabId: string;
  updateCount: number;
} = {
  tabs: [],
  activeTabId: '',
  updateCount: 0,
};

function useTestSession(): SessionApi {
  // 外部变更及读盘回填沿用真实 reducer，确保测试观察到与应用相同的冲突生命周期。
  const [, render] = useReducer((revision: number) => revision + 1, 0);
  const apply = useCallback((action: SessionAction) => {
    const state = { ...sessionState, recentFiles: [] };
    const next = sessionReducer(state, action);
    if (next === state) return;
    sessionState.tabs = next.tabs;
    if (action.type === 'replaceFileIfUnchanged' || action.type === 'updateActiveFile') sessionState.updateCount++;
    render();
  }, []);
  const setExternalChange = useCallback<SessionApi['setExternalChange']>((id, path, status) => {
    apply({ type: 'setExternalChange', id, path, status });
  }, [apply]);
  const replaceFileIfUnchanged = useCallback<SessionApi['replaceFileIfUnchanged']>((id, expected, file) => {
    apply({ type: 'replaceFileIfUnchanged', id, expected, file });
  }, [apply]);
  const cur = sessionState.tabs.find((t) => t.id === sessionState.activeTabId);
  const placeholder: OpenedFile = cur?.file ?? {
    path: '',
    name: '',
    content: '',
    dirty: false,
    lastSavedContent: '',
    fileType: 'markdown',
  };
  const updateActiveFile = useCallback<SessionApi['updateActiveFile']>((updater) => {
    apply({ type: 'updateActiveFile', updater });
  }, [apply]);
  return {
    tabs: sessionState.tabs,
    activeTabId: sessionState.activeTabId,
    activeTab: cur,
    activeFile: placeholder,
    recentFiles: [],
    editorMode: 'wysiwyg',
    rightPanelMode: 'none',
    showHomePage: !cur,
    openInNewTab: () => undefined,
    newBlankTab: () => undefined,
    switchTab: (id: string) => { sessionState.activeTabId = id; },
    closeTab: async () => true,
    closeOthers: () => undefined,
    closeToRight: () => undefined,
    closeAll: () => undefined,
    // ISS-221：桩同步 reducer 语义（置 pathInvalid），否则守卫测试空转。
    markPathInvalid: (id: string) => {
      const idx = sessionState.tabs.findIndex((t) => t.id === id);
      if (idx >= 0) sessionState.tabs[idx] = { ...sessionState.tabs[idx], pathInvalid: true };
    },
    updateFile: (id, updater) => { if (sessionState.activeTabId === id) updateActiveFile(updater); },
    setExternalChange,
    replaceFileIfUnchanged,
    updateActiveFile,
    updateActiveTabMeta: vi.fn(),
    recordRecentFile: () => undefined,
    removeRecentFile: () => undefined,
    clearRecentFiles: () => undefined,
    tearOffViaDrag: async () => false,
    mergeBackTab: async () => false,
  };
}

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => tauriWindowMock,
}));

vi.mock('@tauri-apps/api/core', () => tauriCoreMock);
vi.mock('@tauri-apps/api/event', () => tauriEventMock);

vi.mock('../services/fileService', () => fileServiceMock);
vi.mock('../services/imageAssetPersistenceService', () => persistMock);

// 直接 mock fileWatchService：把「fileWatchService 内部 async listen 时序」与
// 「AppLayout 对 watch 事件的反应」解耦。onWatchChanged 注册的 listener 存入
// hoisted set，测试通过 getWatchChangedHandler 拿到的 handler 直接调用这些 listener。
// 这避免真实 fileWatchService 在 fake timers + jsdom 下 ensureListening 的
// await import 时序永不收敛（导致 6 个集成测试 5s 超时）。
const fileWatchMock = vi.hoisted(() => {
  const changedListeners = new Set<(event: { path: string; kind: string }) => void>();
  return {
    changedListeners,
    onWatchChanged: (listener: (event: { path: string; kind: string }) => void) => {
      changedListeners.add(listener);
      return () => changedListeners.delete(listener);
    },
    onWatchError: () => () => undefined,
    watchFile: vi.fn().mockResolvedValue(undefined),
    unwatchFile: vi.fn().mockResolvedValue(undefined),
    __resetFileWatchServiceForTests: () => changedListeners.clear(),
  };
});
vi.mock('../services/fileWatchService', () => fileWatchMock);

vi.mock('../services/updateService', () => ({
  checkForAppUpdate: updateServiceMock.checkForAppUpdate,
  downloadAppUpdate: updateServiceMock.downloadAppUpdate,
  installDownloadedAppUpdate: updateServiceMock.installDownloadedAppUpdate,
  categorizeUpdateError: () => 'generic' as const,
}));

vi.mock('../hooks/useSession', () => ({
  useSession: () => useTestSession(),
}));

vi.mock('../components/EditorPane', () => ({
  EditorPane: () => null,
}));

vi.mock('../components/WysiwygEditorPane', () => ({
  WysiwygEditorPane: () => null,
}));

vi.mock('../components/SettingsPage', () => ({
  SettingsPage: () => (
    <div className="settings-overlay">
      <div className="settings-modal">
        <div className="settings-modal-content">settings-page-content</div>
      </div>
    </div>
  ),
}));

vi.mock('../components/settings/preloadSections', () => ({
  preloadGeneralSection: () => Promise.resolve(),
  preloadEditorSection: () => Promise.resolve(),
  preloadPreviewSection: () => Promise.resolve(),
  preloadAppearanceSection: () => Promise.resolve(),
  preloadExportSection: () => Promise.resolve(),
  preloadHtmlExportSection: () => Promise.resolve(),
  preloadLicenseSection: () => Promise.resolve(),
  preloadAboutSection: () => Promise.resolve(),
}));

function flushPromises(): Promise<void> {
  // fake timers 下 setTimeout 不自动推进，改用 microtask 链 flush React state 更新，
  // 避免与 vi.useFakeTimers() 死锁导致 5s 超时。debounce 的 setTimeout 仍由测试显式
  // vi.advanceTimersByTime 驱动。
  return Promise.resolve().then(() => undefined).then(() => undefined);
}

function activateTab(path: string, dirty: boolean, content = '初始内容'): void {
  sessionState.tabs = [{
    id: 'tab-1',
    editorMode: 'wysiwyg',
    rightPanelMode: 'none',
    draftPersisted: true,
    isPlaceholder: false,
    file: {
      path,
      name: path.split('/').pop() ?? 'demo.md',
      content,
      dirty,
      lastSavedContent: content,
      fileType: 'markdown',
    },
  }];
  sessionState.activeTabId = 'tab-1';
  sessionState.updateCount = 0;
}

function getWatchChangedHandler(): (event: { payload: unknown }) => void {
  // 通过 mock 的 fileWatchService.onWatchChanged 捕获 AppLayout 注册的 listener。
  // 保持原调用约定 handler({ payload: { path, kind } })：内部 unwrap payload 后分发。
  if (fileWatchMock.changedListeners.size === 0) {
    throw new Error('watch:changed handler not registered');
  }
  return (event: { payload: unknown }) => {
    const payload = event.payload as { path: string; kind: string };
    for (const listener of fileWatchMock.changedListeners) {
      listener(payload);
    }
  };
}

describe('AppLayout ISS-188 自动重载外部修改', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    __resetFileWatchServiceForTests();
    sessionState.tabs = [];
    sessionState.activeTabId = '';
    sessionState.updateCount = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    tauriWindowMock.onDragDropEvent.mockResolvedValue(vi.fn());
    tauriWindowMock.setTitle.mockResolvedValue(undefined);
    tauriCoreMock.invoke.mockResolvedValue([]);
    tauriEventMock.listen.mockResolvedValue(vi.fn());
    fileServiceMock.openPath.mockImplementation(async (path: string) => ({
      path,
      name: path.split('/').pop() ?? 'demo.md',
      content: '新磁盘内容',
      dirty: false,
      lastSavedContent: '新磁盘内容',
      fileType: 'markdown',
    }));
    fileServiceMock.openFile.mockResolvedValue(null);
    fileServiceMock.saveFile.mockImplementation(async (file: { path: string; content: string; name: string }) => ({
      ...file,
      dirty: false,
      lastSavedContent: file.content,
    }));
    fileServiceMock.saveFileAs.mockImplementation(async (file: { path: string; content: string; name: string }) => ({
      ...file,
      dirty: false,
      lastSavedContent: file.content,
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.useRealTimers();
    vi.clearAllMocks();
    __resetFileWatchServiceForTests();
  });

  it('非 dirty tab 收到 watch:changed.modify → 150ms 后调用 openPath 读盘并写入', async () => {
    activateTab('/Users/demo/a.md', false);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/a.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });

    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/Users/demo/a.md', expect.any(String));
  });

  it('#227: 后台标签收到 modify → 按原 tabId 读盘，不影响当前标签', async () => {
    const mkTab = (id: string, path: string): Tab => ({
      id,
      editorMode: 'wysiwyg',
      rightPanelMode: 'none',
      draftPersisted: true,
      isPlaceholder: false,
      file: {
        path,
        name: path.split('/').pop() ?? 'demo.md',
        content: `${id} 初始`,
        dirty: false,
        lastSavedContent: `${id} 初始`,
        fileType: 'markdown',
      },
    });
    sessionState.tabs = [mkTab('tab-1', '/Users/demo/a.md'), mkTab('tab-2', '/Users/demo/b.md')];
    sessionState.activeTabId = 'tab-1';
    sessionState.updateCount = 0;

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(fileWatchMock.watchFile).toHaveBeenCalledWith('/Users/demo/a.md');
    expect(fileWatchMock.watchFile).toHaveBeenCalledWith('/Users/demo/b.md');

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/b.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });

    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/Users/demo/b.md', expect.any(String));
    expect(sessionState.tabs.find((tab) => tab.id === 'tab-2')?.file.content).toBe('新磁盘内容');
    expect(sessionState.tabs.find((tab) => tab.id === 'tab-1')?.file.content).toBe('tab-1 初始');
  });

  it('同路径的多个干净标签共享读盘结果，所有未保存标签分别保留冲突', async () => {
    const path = '/synthetic/同一份.md';
    activateTab(path, false);
    const first = sessionState.tabs[0];
    const copy = (id: string, dirty: boolean) => ({
      ...first, id, file: { ...first.file, dirty, content: id },
    });
    sessionState.tabs = [first, copy('clean', false), copy('draft1', true), copy('draft2', true)];
    sessionState.activeTabId = 'draft2';
    await act(async () => { root.render(<AppLayout />); });
    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path, kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    expect(fileWatchMock.watchFile).toHaveBeenCalledTimes(1);
    expect(fileServiceMock.openPath).toHaveBeenCalledTimes(1);
    expect(sessionState.tabs.map((t) => t.file.content)).toEqual(['新磁盘内容', '新磁盘内容', 'draft1', 'draft2']);
    expect(host.textContent).toContain('文件已在外部修改');
    sessionState.activeTabId = 'draft1';
    await act(async () => { root.render(<AppLayout />); });
    expect(host.textContent).toContain('文件已在外部修改');
  });

  it('#227: 后台 dirty 标签收到 modify → 切回时显示外部修改提示', async () => {
    const mkTab = (id: string, path: string, dirty: boolean): Tab => ({
      id,
      editorMode: 'wysiwyg',
      rightPanelMode: 'none',
      draftPersisted: true,
      isPlaceholder: false,
      file: {
        path,
        name: path.split('/').pop() ?? 'demo.md',
        content: `${id} 初始`,
        dirty,
        lastSavedContent: `${id} 初始`,
        fileType: 'markdown',
      },
    });
    sessionState.tabs = [mkTab('tab-1', '/Users/demo/a.md', false), mkTab('tab-2', '/Users/demo/b.md', true)];
    sessionState.activeTabId = 'tab-1';

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/b.md', kind: 'modify' } });
      await flushPromises();
    });
    expect(host.textContent).not.toContain('文件已在外部修改');

    sessionState.activeTabId = 'tab-2';
    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    expect(host.textContent).toContain('文件已在外部修改');
    expect(fileServiceMock.openPath).not.toHaveBeenCalledWith('/Users/demo/b.md', expect.any(String));
  });

  it('#227: 读盘期间再次收到修改 → 完成后补读最新内容', async () => {
    activateTab('/Users/demo/rapid.md', false);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    let resolveFirst: (file: OpenedFile) => void = () => {};
    fileServiceMock.openPath.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/rapid.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    expect(fileServiceMock.openPath).toHaveBeenCalledTimes(1);

    await act(async () => {
      handler({ payload: { path: '/Users/demo/rapid.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    expect(fileServiceMock.openPath).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveFirst({
        path: '/Users/demo/rapid.md',
        name: 'rapid.md',
        content: '第一次磁盘内容',
        dirty: false,
        lastSavedContent: '第一次磁盘内容',
        fileType: 'markdown',
      });
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(fileServiceMock.openPath).toHaveBeenCalledTimes(2);
    expect(sessionState.tabs.find((tab) => tab.id === 'tab-1')?.file.content).toBe('新磁盘内容');
  });

  it('重读耗时超过自动保存周期时，新输入不会抢先覆盖外部修改', async () => {
    const path = '/synthetic/慢读.md';
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: true }));
    activateTab(path, false);
    const { saveFile } = await vi.importActual<typeof import('../services/fileService')>('../services/fileService');
    fileServiceMock.saveFile.mockImplementationOnce(saveFile);
    persistMock.persistPendingImageAssets.mockResolvedValue({ replacements: [], failures: [] });
    let finishRead!: (file: OpenedFile) => void;
    fileServiceMock.openPath.mockImplementationOnce(() => new Promise((resolve) => { finishRead = resolve; }));
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => {
      getWatchChangedHandler()({ payload: { path, kind: 'modify' } });
      await vi.advanceTimersByTimeAsync(160);
    });
    expect(fileServiceMock.openPath).toHaveBeenCalledTimes(1);
    const tab = sessionState.tabs[0];
    sessionState.tabs = [{ ...tab, file: { ...tab.file, content: '后来输入', dirty: true } }];
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { await vi.advanceTimersByTimeAsync(900); });
    expect(tauriCoreMock.invoke).not.toHaveBeenCalledWith('write_opened_document', expect.anything());
    await act(async () => {
      finishRead({ ...tab.file, content: '外部改动', lastSavedContent: '外部改动' });
    });
    expect(host.textContent).toContain('文件已在外部修改');
    expect(sessionState.tabs[0].file.content).toBe('后来输入');
  });

  it.each(['自动', '手动'])('#227: %s保存已开始准备时检测到外部修改，不写回磁盘', async (mode) => {
    const path = '/Users/demo/conflict.md';
    const { saveFile, matchesDiskVersion } = await vi.importActual<typeof import('../services/fileService')>('../services/fileService');
    fileServiceMock.saveFile.mockImplementationOnce(saveFile);
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: mode === '自动' }));
    activateTab(path, true, '未保存草稿');
    if (mode === '自动') {
      sessionState.tabs[0].file.lastSavedContent = '原稿';
      sessionState.tabs[0].file.diskBaseline = 'utf8';
      fileServiceMock.matchesDiskVersion.mockImplementationOnce(matchesDiskVersion);
      tauriCoreMock.invoke.mockImplementation(async (cmd: string) =>
        cmd === 'read_opened_document' ? new TextEncoder().encode('原稿') : [],
      );
    }
    let finishPreparation: (result: { replacements: []; failures: [] }) => void = () => {};
    persistMock.persistPendingImageAssets.mockImplementationOnce(
      () => new Promise((resolve) => { finishPreparation = resolve; }),
    );

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      if (mode === '自动') vi.advanceTimersByTime(800);
      else window.dispatchEvent(new KeyboardEvent('keydown', { ctrlKey: true, key: 's' }));
      await flushPromises();
    });
    expect(persistMock.persistPendingImageAssets).toHaveBeenCalledWith(expect.anything(), path, '未保存草稿');

    await act(async () => {
      getWatchChangedHandler()({ payload: { path, kind: 'modify' } });
      finishPreparation({ replacements: [], failures: [] });
      await flushPromises();
    });
    expect(host.textContent).toContain('文件已在外部修改');
    expect(fileServiceMock.saveFile).toHaveBeenCalledTimes(1);
    expect(tauriCoreMock.invoke).not.toHaveBeenCalledWith('write_opened_document', expect.anything());
    expect(sessionState.tabs[0].file.content).toBe('未保存草稿');
  });

  it('手动重载返回前又收到外部修改，不得采用旧版本或解除保护', async () => {
    const path = '/synthetic/newer-version.md';
    activateTab(path, true, '本地草稿');
    await act(async () => { root.render(<AppLayout />); });
    const notify = () => getWatchChangedHandler()({ payload: { path, kind: 'modify' } });
    act(notify);
    let finishRead!: (file: OpenedFile) => void;
    fileServiceMock.openPath.mockImplementationOnce(() => new Promise<OpenedFile>((resolve) => { finishRead = resolve; }));
    const reload = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button.status-notice-action'))
      .find((button) => button.textContent?.includes('放弃本地并重载'))!;
    await act(async () => { reload().click(); await flushPromises(); });
    await act(async () => {
      notify();
      finishRead({ ...sessionState.tabs[0].file, content: '较早版本', lastSavedContent: '较早版本', dirty: false });
    });
    expect(sessionState.tabs[0]).toMatchObject({ file: { content: '本地草稿', dirty: true }, autoSaveGuard: 'conflict' });
    await act(async () => { reload().click(); await flushPromises(); });
    expect(sessionState.tabs[0].file.content).toBe('新磁盘内容');
    expect(sessionState.tabs[0].autoSaveGuard).toBeUndefined();
  });

  it.each(['conflict', 'dismissed'] as const)('撤销到保存基线后再次通知不能替代用户裁决 %s', async (autoSaveGuard) => {
    const path = '/synthetic/guarded.md';
    activateTab(path, false, '保留原文');
    sessionState.tabs = [{ ...sessionState.tabs[0], autoSaveGuard }];
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => {
      getWatchChangedHandler()({ payload: { path, kind: 'modify' } });
      await vi.advanceTimersByTimeAsync(1000);
    });
    expect(sessionState.tabs[0]).toMatchObject({ file: { content: '保留原文' }, autoSaveGuard });
    expect(fileServiceMock.openPath).not.toHaveBeenCalled();
    expect(fileServiceMock.saveFile).not.toHaveBeenCalled();
  });

  it('#227: 关闭自动刷新后仍可从标签菜单重新载入', async () => {
    const path = '/Users/demo/manual.md';
    localStorage.setItem('folia-settings', JSON.stringify({ autoReloadExternalChanges: false }));
    activateTab(path, false);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      host.querySelector('[role="tab"][data-tab="tab-1"]')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const reloadItem = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((item) => item.textContent === '重新载入');
    expect(reloadItem).toBeTruthy();
    await act(async () => {
      reloadItem!.click();
      await flushPromises();
    });

    expect(fileServiceMock.openPath).toHaveBeenCalledWith(path, expect.any(String));
    expect(sessionState.tabs[0].file.content).toBe('新磁盘内容');
    expect(fileServiceMock.saveFile).not.toHaveBeenCalled();
  });

  it('手动重载解码失败时保留编辑并阻止自动保存', async () => {
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: true, autoReloadExternalChanges: false }));
    activateTab('/synthetic/manual.md', false);
    let rejectRead!: (error: Error) => void;
    fileServiceMock.openPath.mockImplementationOnce(() => new Promise((_resolve, reject) => { rejectRead = reject; }));
    await act(async () => { root.render(<AppLayout />); await flushPromises(); });
    await act(async () => {
      host.querySelector('[role="tab"][data-tab="tab-1"]')!.dispatchEvent(
        new MouseEvent('contextmenu', { bubbles: true, cancelable: true }),
      );
    });
    const reload = Array.from(host.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
      .find((item) => item.textContent === '重新载入')!;
    await act(async () => { reload.click(); await flushPromises(); });
    expect(sessionState.tabs[0].autoSaveGuard).toBe('verify');
    await act(async () => {
      sessionState.tabs[0].file = { ...sessionState.tabs[0].file, content: '本地编辑', dirty: true };
      root.render(<AppLayout />);
      await flushPromises();
    });
    const error = new Error('invalid bytes');
    error.name = 'InvalidDocumentEncodingError';
    await act(async () => { rejectRead(error); await flushPromises(); });
    expect(sessionState.tabs[0].autoSaveGuard).toBe('conflict');
    expect(sessionState.tabs[0].file.content).toBe('本地编辑');
    await act(async () => { vi.advanceTimersByTime(1000); await flushPromises(); });
    expect(fileServiceMock.saveFile).not.toHaveBeenCalled();
  });

  it('dirty tab 收到 watch:changed.modify → 不调用 openPath，改为显示「外部修改」提示', async () => {
    activateTab('/Users/demo/dirty.md', true);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/dirty.md', kind: 'modify' } });
      vi.advanceTimersByTime(300);
      await flushPromises();
    });

    // 安全门：dirty 时禁止自动 reload
    expect(fileServiceMock.openPath).not.toHaveBeenCalledWith('/Users/demo/dirty.md', expect.any(String));
    // StatusBar 应显示「外部修改」提示 + 两个按钮
    expect(host.textContent).toContain('文件已在外部修改');
    expect(host.textContent).toContain('放弃本地并重载');
    expect(host.textContent).toContain('忽略');
  });

  it('关闭开关 autoReloadExternalChanges → 忽略 watch:changed', async () => {
    activateTab('/Users/demo/off.md', false);

    const { updateSettings } = await import('../services/settingsService');
    updateSettings({ autoReloadExternalChanges: false });

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    // 关闭开关时 effect 早退（if (!settings.autoReloadExternalChanges) return），
    // 不会注册 onWatchChanged listener——这是正确产品行为：不订阅就不可能 reload。
    // 因此无需也无法触发 watch 事件；直接断言 listener 未注册 + openPath 未被调用。
    expect(fileWatchMock.changedListeners.size).toBe(0);
    expect(fileServiceMock.openPath).not.toHaveBeenCalledWith('/Users/demo/off.md', expect.any(String));
    // 提示也不应出现
    expect(host.textContent).not.toContain('文件已在外部修改');
  });

  it('dirty tab 收到 watch:changed → 点「忽略」清掉提示；再点「放弃本地并重载」调 openPath', async () => {
    activateTab('/Users/demo/dirty.md', true);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/dirty.md', kind: 'modify' } });
      await flushPromises();
    });
    expect(host.textContent).toContain('文件已在外部修改');

    // 点「忽略」
    const dismissButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button.status-notice-action'))
      .find((b) => b.textContent?.includes('忽略'));
    expect(dismissButton).toBeTruthy();
    await act(async () => {
      dismissButton!.click();
      await flushPromises();
    });
    expect(host.textContent).not.toContain('文件已在外部修改');

    // 再触发一次 + 点「放弃本地并重载」
    await act(async () => {
      handler({ payload: { path: '/Users/demo/dirty.md', kind: 'modify' } });
      await flushPromises();
    });
    expect(host.textContent).toContain('文件已在外部修改');

    const reloadButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button.status-notice-action'))
      .find((b) => b.textContent?.includes('放弃本地并重载'));
    expect(reloadButton).toBeTruthy();
    await act(async () => {
      reloadButton!.click();
      await flushPromises();
    });

    // openPath 被调用（即使 tab dirty 也会调，因为是用户主动行为）
    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/Users/demo/dirty.md', expect.any(String));
    // 提示被清掉
    expect(host.textContent).not.toContain('文件已在外部修改');
  });

  it('watch:changed.create / remove 不触发 reload（仅 modify）', async () => {
    activateTab('/Users/demo/k.md', false);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/k.md', kind: 'create' } });
      handler({ payload: { path: '/Users/demo/k.md', kind: 'remove' } });
      vi.advanceTimersByTime(300);
      await flushPromises();
    });

    expect(fileServiceMock.openPath).not.toHaveBeenCalled();
  });
});

describe('AppLayout ISS-189 dirty 抑制窗口集成', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    __resetFileWatchServiceForTests();
    sessionState.tabs = [];
    sessionState.activeTabId = '';
    sessionState.updateCount = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    tauriWindowMock.onDragDropEvent.mockResolvedValue(vi.fn());
    tauriWindowMock.setTitle.mockResolvedValue(undefined);
    tauriCoreMock.invoke.mockResolvedValue([]);
    tauriEventMock.listen.mockResolvedValue(vi.fn());
    fileServiceMock.openFile.mockResolvedValue(null);
    fileServiceMock.openPath.mockImplementation(async (path: string) => ({
      path,
      name: path.split('/').pop() ?? 'demo.md',
      content: '新磁盘内容',
      dirty: false,
      lastSavedContent: '新磁盘内容',
      fileType: 'markdown',
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.useRealTimers();
    vi.clearAllMocks();
    __resetFileWatchServiceForTests();
  });

  it('自动 reload 完成后 — 重新读盘内容被写入当前 tab，dirty 保持 false', async () => {
    // 注：本测试不验证 dirtySuppression 抑制路径本身——WysiwygEditorPane 被 mock
    // 为 null（见 vi.mock），[source] effect 不执行 setValue，onChange 路径不触发。
    // 抑制窗口的正确性由 dirtySuppression.test.ts（含 200ms 防抖覆盖测试）+
    // WysiwygEditorPane 的 setValue 包 applyWithSuppression 保证。本测试只验证
    // AppLayout 编排层：自动 reload 写入磁盘内容、dirty 由 openPath 返回值决定。
    activateTab('/Users/demo/rel.md', false);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    // 触发 watch:changed → 走自动 reload
    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/rel.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });

    // openPath 被调
    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/Users/demo/rel.md', expect.any(String));
    expect(sessionState.updateCount).toBeGreaterThanOrEqual(1);

    // tab 应已写入新磁盘内容，且 dirty 为 false（openPath 返回 dirty=false）
    const tab = sessionState.tabs.find((t) => t.id === 'tab-1');
    expect(tab?.file.content).toBe('新磁盘内容');
    expect(tab?.file.dirty).toBe(false);
  });

  it('#227: 读盘期间切换标签，结果仍回填原标签', async () => {
    const mkTab = (id: string, path: string): Tab => ({
      id,
      editorMode: 'wysiwyg',
      rightPanelMode: 'none',
      draftPersisted: true,
      isPlaceholder: false,
      file: {
        path,
        name: path.split('/').pop() ?? 'demo.md',
        content: `${id} 初始`,
        dirty: false,
        lastSavedContent: `${id} 初始`,
        fileType: 'markdown',
      },
    });
    sessionState.tabs = [mkTab('tab-1', '/Users/demo/a.md'), mkTab('tab-2', '/Users/demo/b.md')];
    sessionState.activeTabId = 'tab-1';
    sessionState.updateCount = 0;

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    // openPath 异步挂起，便于在 await 期间切 tab
    let resolveOpen: (v: { path: string; name: string; content: string; dirty: boolean; lastSavedContent: string; fileType: string }) => void = () => {};
    fileServiceMock.openPath.mockImplementationOnce(() => new Promise((r) => { resolveOpen = r; }));

    const handler = getWatchChangedHandler();
    await act(async () => {
      handler({ payload: { path: '/Users/demo/a.md', kind: 'modify' } });
      vi.advanceTimersByTime(160); // 越过 150ms debounce，performReload 启动
      await flushPromises();
    });

    const updateCountBeforeResolve = sessionState.updateCount;

    sessionState.activeTabId = 'tab-2';
    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    await act(async () => {
      resolveOpen({ path: '/Users/demo/a.md', name: 'a.md', content: 'A 新内容', dirty: false, lastSavedContent: 'A 新内容', fileType: 'markdown' });
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(sessionState.updateCount).toBe(updateCountBeforeResolve + 1);
    const tab2 = sessionState.tabs.find((t) => t.id === 'tab-2');
    expect(tab2?.file.content).toBe('tab-2 初始');
    const tab1 = sessionState.tabs.find((t) => t.id === 'tab-1');
    expect(tab1?.file.content).toBe('A 新内容');
  });
});
// ISS-209 / Issue #149:降级恢复 tab(draftPersisted=false + content='' + dirty=true)
// 的重读窗口内,autosave 800ms tick 不得触发 saveFile——否则以空 content 覆盖
// 磁盘文件(数据丢失)。修法:autosave 守卫加 reloading 条件。
describe('AppLayout ISS-209 降级恢复 autosave 竞态', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    // review MINOR-1 变异验证:settingsService 默认 autoSave:false,不开启则
    // autosave effect 无条件早退、守卫删掉测试也 PASS(空转覆盖)。必须显式
    // 开启 autosave 才能让本用例真正锁死「重读窗口内 tick 不触发 saveFile」。
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: true }));
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    localStorage.removeItem('folia-settings');
    host.remove();
  });

  function activateDegradedTab(path: string): void {
    sessionState.tabs = [{
      id: 'tab-1',
      editorMode: 'wysiwyg',
      rightPanelMode: 'none',
      draftPersisted: false,
      isPlaceholder: false,
      file: {
        path,
        name: path.split('/').pop() ?? 'degraded.md',
        content: '',
        dirty: true,
        lastSavedContent: '',
        fileType: 'markdown',
      },
    }];
    sessionState.activeTabId = 'tab-1';
    sessionState.updateCount = 0;
  }

  it('重读窗口内 autosave tick 不触发 saveFile(防空 content 覆盖磁盘)', async () => {
    activateDegradedTab('/Users/demo/degraded.md');
    fileServiceMock.saveFile.mockClear();
    let root: Root | null = null;

    await act(async () => {
      root = createRoot(host);
      root.render(<AppLayout />);
      await flushPromises();
    });

    // autosave 800ms tick 落在重读窗口内(不推进 openPath 的 resolve)
    await act(async () => {
      vi.advanceTimersByTime(900);
      await flushPromises();
    });

    // 修复前:dirty=true → saveFile(file) 以 content='' 落盘 → 清空磁盘
    expect(fileServiceMock.saveFile).not.toHaveBeenCalled();

    await act(async () => {
      root?.unmount();
    });
  });
});

// ISS-221 / Issue #151:降级 tab 重读失败(openPath reject → markPathInvalid)后,
// ISS-209 守卫因 reloading 派生式含 !pathInvalid 而解除——此时 content=''、dirty=true
// 依旧成立,800ms tick 会 saveFile(''):文件已删则被 fs::write 重建为空文件,暂时性
// IO/锁错误则盘上原文件被空内容覆盖。修法:autosave 守卫追加 pathInvalid 条件,
// 与 reloading 同源收口——pathInvalid tab 路径已不可信,本就不该再对它自动写盘。
describe('AppLayout ISS-221 pathInvalid 期间 autosave 抑制', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    // 同 ISS-209 组:必须显式开启 autosave,否则守卫测试空转。
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: true }));
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
    localStorage.removeItem('folia-settings');
    host.remove();
  });

  function activateDegradedTab(path: string): void {
    sessionState.tabs = [{
      id: 'tab-1',
      editorMode: 'wysiwyg',
      rightPanelMode: 'none',
      draftPersisted: false,
      isPlaceholder: false,
      file: {
        path,
        name: path.split('/').pop() ?? 'degraded.md',
        content: '',
        dirty: true,
        lastSavedContent: '',
        fileType: 'markdown',
      },
    }];
    sessionState.activeTabId = 'tab-1';
    sessionState.updateCount = 0;
  }

  it('重读失败转 pathInvalid 后,800ms tick 不得 saveFile(防空内容覆盖/重建空文件)', async () => {
    activateDegradedTab('/Users/demo/missing.md');
    fileServiceMock.openPath.mockRejectedValue(new Error('no such file'));
    persistMock.persistPendingImageAssets.mockResolvedValue({ replacements: [], failures: [] });
    fileServiceMock.saveFile.mockClear();
    let root: Root | null = null;

    await act(async () => {
      root = createRoot(host);
      root.render(<AppLayout />);
      await flushPromises();
    });
    // openPath 已 reject → markPathInvalid 已把 sessionState 置 pathInvalid=true。
    expect(sessionState.tabs[0]?.pathInvalid).toBe(true);

    // 真实链路里 reducer 触发重渲染;测试替身手动重渲染模拟这一拍。
    await act(async () => {
      root?.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(900);
      await flushPromises();
    });

    // 修复前:reloading 因 pathInvalid 解除 → dirty=true 的空 content 走 saveFile。
    expect(fileServiceMock.saveFile).not.toHaveBeenCalled();

    await act(async () => {
      root?.unmount();
    });
  });

  it('pathInvalid 期间用户输入(dirty 保持)同样不触发 autosave;path 无效 tab 的写盘只能走显式另存为', async () => {
    activateDegradedTab('/Users/demo/missing.md');
    fileServiceMock.openPath.mockRejectedValue(new Error('no such file'));
    persistMock.persistPendingImageAssets.mockResolvedValue({ replacements: [], failures: [] });
    fileServiceMock.saveFile.mockClear();
    let root: Root | null = null;

    await act(async () => {
      root = createRoot(host);
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      root?.render(<AppLayout />);
      await flushPromises();
    });

    // 模拟用户在 pathInvalid tab 敲键:content 变非空、dirty=true。
    const idx = sessionState.tabs.findIndex((t) => t.id === sessionState.activeTabId);
    sessionState.tabs[idx] = {
      ...sessionState.tabs[idx],
      file: { ...sessionState.tabs[idx].file, content: '# 手动输入', dirty: true },
    };
    await act(async () => {
      root?.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(900);
      await flushPromises();
    });

    // pathInvalid tab 的自动写盘持续抑制——静默写到已删路径比不写更糟,
    // 用户内容由 session 草稿兜底,显式落盘走 StatusBar「另存为」(ISS-42)。
    expect(fileServiceMock.saveFile).not.toHaveBeenCalled();

    await act(async () => {
      root?.unmount();
    });
  });
});

// ISS-210:autosave 直接 saveFile(file),content 里若有 blob: 引用,
// 未走 persistPendingImageAssets 落盘流程就以死链 content 写盘——
// 手动保存前磁盘上的相对路径永远补不上,重启后图片丢失。
// 验证实际保存流程在写正文前完成图片落盘和替换。
describe('AppLayout ISS-210 autosave 接入图片落盘', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    tauriCoreMock.invoke.mockResolvedValue([]);
    localStorage.setItem('folia-settings', JSON.stringify({ autoSave: true }));
    host = document.createElement('div');
    document.body.append(host);
  });
  afterEach(() => {
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.useRealTimers();
    vi.clearAllMocks();
    localStorage.removeItem('folia-settings');
    host.remove();
  });

  function activateDirtyTab(path: string, content: string): void {
    sessionState.tabs = [{
      id: 'tab-1',
      editorMode: 'wysiwyg',
      rightPanelMode: 'none',
      draftPersisted: false,
      isPlaceholder: false,
      file: {
        path,
        name: path.split('/').pop() ?? 'doc.md',
        content,
        dirty: true,
        lastSavedContent: 'old',
        fileType: 'markdown',
      },
    }];
    sessionState.activeTabId = 'tab-1';
    sessionState.updateCount = 0;
  }

  it.each(['磁盘不同', '缺少基线'])('普通自动保存遇%s时保留草稿并不落盘图片', async (reason) => {
    activateDirtyTab('/Users/demo/纪要.md', '![img](blob:pending-1)');
    const { saveFile, matchesDiskVersion } = await vi.importActual<typeof import('../services/fileService')>('../services/fileService');
    fileServiceMock.saveFile.mockImplementationOnce(saveFile);
    if (reason === '磁盘不同') {
      sessionState.tabs[0].file.diskBaseline = 'utf8';
      fileServiceMock.matchesDiskVersion.mockImplementationOnce(matchesDiskVersion);
      tauriCoreMock.invoke.mockImplementation(async (cmd: string) =>
        cmd === 'read_opened_document' ? new TextEncoder().encode('external') : [],
      );
    }
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(<AppLayout />);
        await flushPromises();
      });
      await act(async () => {
        vi.advanceTimersByTime(900);
        await flushPromises();
      });
      expect(host.textContent).toContain('文件已在外部修改');
      expect(sessionState.tabs[0].file.content).toBe('![img](blob:pending-1)');
      expect(persistMock.persistPendingImageAssets).not.toHaveBeenCalled();
      expect(tauriCoreMock.invoke).not.toHaveBeenCalledWith('write_opened_document', expect.anything());
      if (reason === '缺少基线') expect(fileServiceMock.matchesDiskVersion).not.toHaveBeenCalled();
    } finally {
      await act(async () => { root.unmount(); });
    }
  });

  it('自动保存先落盘图片，只把替换后的相对路径交给写文件命令', async () => {
    activateDirtyTab('/Users/demo/纪要.md', '![img](blob:pending-1)');
    fileServiceMock.saveFile.mockClear();
    const { saveFile, matchesDiskVersion } = await vi.importActual<typeof import('../services/fileService')>('../services/fileService');
    fileServiceMock.saveFile.mockImplementationOnce(saveFile);
    fileServiceMock.matchesDiskVersion.mockImplementationOnce(matchesDiskVersion);
    sessionState.tabs[0].file.diskBaseline = 'utf8';
    tauriCoreMock.invoke.mockImplementation(async (cmd: string) =>
      cmd === 'read_opened_document' ? new TextEncoder().encode('old') : [],
    );
    // persist 返回一条替换:blob:pending-1 → ./纪要.assets/pending-1.png
    persistMock.persistPendingImageAssets.mockResolvedValue({
      replacements: [{ objectUrl: 'blob:pending-1', relativePath: './纪要.assets/pending-1.png' }],
      failures: [],
    });
    let root: Root | null = null;

    await act(async () => {
      root = createRoot(host);
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      vi.advanceTimersByTime(900);
      await flushPromises();
    });

    // 锚点 1:autosave 必须调用 persist(删除 persist 步骤的变异 → 此断言红)
    expect(persistMock.persistPendingImageAssets).toHaveBeenCalledTimes(1);
    expect(persistMock.persistPendingImageAssets).toHaveBeenCalledWith(
      expect.anything(),
      '/Users/demo/纪要.md',
      '![img](blob:pending-1)',
    );
    expect(tauriCoreMock.invoke).toHaveBeenCalledWith('read_opened_document', { path: '/Users/demo/纪要.md' });
    expect(fileServiceMock.matchesDiskVersion).toHaveBeenCalledWith({
      path: '/Users/demo/纪要.md', content: 'old', diskBaseline: 'utf8',
    });
    const writes = tauriCoreMock.invoke.mock.calls.filter(([cmd]) => cmd === 'write_opened_document');
    expect(writes).toEqual([['write_opened_document', {
      path: '/Users/demo/纪要.md', content: '![img](./纪要.assets/pending-1.png)',
    }]]);

    await act(async () => {
      root?.unmount();
    });
  });
});

// ISS-218:iCloud「优化 Mac 存储」卸载本地副本时 notify 上报 Modify(Data(Content)),
// 旧实现照单重读——有网把文件立刻拉回本地(与系统优化存储对抗),弱网 / 中间态
// 可能读回空文档并静默覆盖编辑器(→ session 固化空草稿 → autosave 写回磁盘覆盖原文)。
// 修法:后端把 dataless 文件的事件降级为 `evicted`(前端忽略);前端对「磁盘读回空
// 而编辑器非空」不再静默覆盖,改走 ISS-188 既有的「外部修改」确认提示。
describe('AppLayout ISS-218 iCloud 卸载 / 云占位空读守卫', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    __resetFileWatchServiceForTests();
    sessionState.tabs = [];
    sessionState.activeTabId = '';
    sessionState.updateCount = 0;
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    tauriWindowMock.onDragDropEvent.mockResolvedValue(vi.fn());
    tauriWindowMock.setTitle.mockResolvedValue(undefined);
    tauriCoreMock.invoke.mockResolvedValue([]);
    tauriEventMock.listen.mockResolvedValue(vi.fn());
    fileServiceMock.openFile.mockResolvedValue(null);
    // 默认模拟云占位态:磁盘读回空文档。
    fileServiceMock.openPath.mockImplementation(async (path: string) => ({
      path,
      name: path.split('/').pop() ?? 'demo.md',
      content: '',
      dirty: false,
      lastSavedContent: '',
      fileType: 'markdown',
    }));
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.useRealTimers();
    vi.clearAllMocks();
    __resetFileWatchServiceForTests();
  });

  async function mountWith(path: string, content: string): Promise<(event: { payload: unknown }) => void> {
    activateTab(path, false, content);
    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });
    return getWatchChangedHandler();
  }

  it('watch:changed.evicted 不触发 reload(卸载不是修改,重读只会把文件拉回本地)', async () => {
    const handler = await mountWith('/Users/demo/cloud.md', '# 原文');

    await act(async () => {
      handler({ payload: { path: '/Users/demo/cloud.md', kind: 'evicted' } });
      vi.advanceTimersByTime(300);
      await flushPromises();
    });

    expect(fileServiceMock.openPath).not.toHaveBeenCalled();
    expect(sessionState.updateCount).toBe(0);
    expect(host.textContent).not.toContain('文件已在外部修改');
  });

  it('磁盘读回空而编辑器非空 → 不覆盖内容,改显示「外部修改」提示', async () => {
    const handler = await mountWith('/Users/demo/cloud.md', '# 原文');

    await act(async () => {
      handler({ payload: { path: '/Users/demo/cloud.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    // 重读确实发生了(守卫作用于结果,而非跳过读盘)
    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/Users/demo/cloud.md', expect.any(String));
    // 修复前:updateActiveFile(() => opened) 把 content='' 写进 tab → 编辑器空白
    expect(sessionState.updateCount).toBe(0);
    expect(sessionState.tabs[0]?.file.content).toBe('# 原文');
    expect(sessionState.tabs[0]?.file.dirty).toBe(false);
    // 复用 ISS-188 的确认提示,用户可显式决定
    expect(host.textContent).toContain('文件已在外部修改');
    expect(host.textContent).toContain('放弃本地并重载');
  });

  it('#179 review: edits during manual reload retain the external-change notice and allow retry', async () => {
    const path = '/synthetic/manual-reload.md';
    const handler = await mountWith(path, '# Original');
    await act(async () => {
      handler({ payload: { path, kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    expect(host.textContent).toContain('文件已在外部修改');
    let finishRead!: (file: OpenedFile) => void;
    fileServiceMock.openPath.mockImplementationOnce(() => new Promise<OpenedFile>((resolve) => { finishRead = resolve; }));
    const reloadButton = () => Array.from(host.querySelectorAll<HTMLButtonElement>('button.status-notice-action'))
      .find((button) => button.textContent?.includes('放弃本地并重载'))!;
    await act(async () => { reloadButton().click(); await flushPromises(); });
    expect(finishRead).toBeTypeOf('function');
    const tab = sessionState.tabs[0];
    sessionState.tabs = [{ ...tab, file: { ...tab.file, content: '# New unsaved edit', dirty: true } }];
    await act(async () => { root.render(<AppLayout />); await flushPromises(); });
    const diskFile: OpenedFile = { ...tab.file, content: '# Disk version', lastSavedContent: '# Disk version', dirty: false };
    await act(async () => { finishRead(diskFile); await flushPromises(); });
    expect(sessionState.updateCount).toBe(0);
    expect(sessionState.tabs[0].file.content).toBe('# New unsaved edit');
    expect(sessionState.tabs[0].file.dirty).toBe(true);
    // 旧代码虽拒绝了快照，却无条件关闭提示，用户无法继续重载。
    expect(host.textContent).toContain('文件已在外部修改');
    expect(reloadButton()).toBeTruthy();
    fileServiceMock.openPath.mockResolvedValueOnce(diskFile);
    await act(async () => { reloadButton().click(); await flushPromises(); });
    await act(async () => { root.render(<AppLayout />); await flushPromises(); });
    expect(sessionState.updateCount).toBe(1);
    expect(sessionState.tabs[0].file.content).toBe('# Disk version');
    expect(host.textContent).not.toContain('文件已在外部修改');
  });

  it('提示后用户点「放弃本地并重载」→ 主动决定,磁盘内容(即使为空)照常写入', async () => {
    const handler = await mountWith('/Users/demo/cloud.md', '# 原文');

    await act(async () => {
      handler({ payload: { path: '/Users/demo/cloud.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });
    expect(host.textContent).toContain('文件已在外部修改');

    const reloadButton = Array.from(host.querySelectorAll<HTMLButtonElement>('button.status-notice-action'))
      .find((b) => b.textContent?.includes('放弃本地并重载'));
    expect(reloadButton).toBeTruthy();
    await act(async () => {
      reloadButton!.click();
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    // 手动重载不经守卫:用户明确要磁盘内容
    expect(sessionState.updateCount).toBe(1);
    expect(sessionState.tabs[0]?.file.content).toBe('');
    expect(host.textContent).not.toContain('文件已在外部修改');
  });

  it('编辑器本就为空时磁盘读回空 → 正常写入、不提示(真实空文件不误伤)', async () => {
    const handler = await mountWith('/Users/demo/empty.md', '');

    await act(async () => {
      handler({ payload: { path: '/Users/demo/empty.md', kind: 'modify' } });
      vi.advanceTimersByTime(160);
      await flushPromises();
    });
    await act(async () => {
      await flushPromises();
    });

    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/Users/demo/empty.md', expect.any(String));
    expect(sessionState.updateCount).toBe(1);
    expect(host.textContent).not.toContain('文件已在外部修改');
  });
});
