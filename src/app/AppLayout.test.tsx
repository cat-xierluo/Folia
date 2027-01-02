// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppLayout } from './AppLayout';
import { loadSession, saveSession } from '../services/sessionStore';
import { setLastOpenedPath, updateSettings } from '../services/settingsService';
import type { OpenedFile } from '../types/document';
import type { Update } from '@tauri-apps/plugin-updater';
import type { UpdateCheckResult, UpdateProgress } from '../services/updateService';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const updateServiceMock = vi.hoisted(() => ({
  checkForAppUpdate: vi.fn<() => Promise<UpdateCheckResult>>().mockResolvedValue({ status: 'not-available' }),
  downloadAppUpdate: vi.fn<(update: Update, onProgress?: (progress: UpdateProgress) => void) => Promise<void>>(),
  installDownloadedAppUpdate: vi.fn<() => Promise<void>>(),
}));

const tauriWindowMock = vi.hoisted(() => ({
  onDragDropEvent: vi.fn().mockResolvedValue(vi.fn()),
  setTitle: vi.fn().mockResolvedValue(undefined),
}));

const tauriCoreMock = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const tauriEventMock = vi.hoisted(() => ({
  listen: vi.fn(),
}));

const fileServiceMock = vi.hoisted(() => ({
  openFile: vi.fn(),
  openPath: vi.fn(),
  saveFile: vi.fn(),
  saveFileAs: vi.fn(),
}));

const editorPaneMock = vi.hoisted(() => ({
  source: '',
  renderCount: 0,
}));

vi.mock('@tauri-apps/api/window', () => ({
  getCurrentWindow: () => tauriWindowMock,
}));

vi.mock('@tauri-apps/api/core', () => tauriCoreMock);

vi.mock('@tauri-apps/api/event', () => tauriEventMock);

vi.mock('../services/fileService', () => fileServiceMock);

vi.mock('../services/updateService', async (importOriginal) => {
  // ISS-84：保留真实的 categorizeUpdateError，让下载错误的本地化测试与检查路径
  // 共用同一套归类逻辑（而非各自 mock），与产品代码「三条路径共用一套」对齐。
  const actual = await importOriginal<typeof import('../services/updateService')>();
  return {
    ...actual,
    checkForAppUpdate: updateServiceMock.checkForAppUpdate,
    downloadAppUpdate: updateServiceMock.downloadAppUpdate,
    installDownloadedAppUpdate: updateServiceMock.installDownloadedAppUpdate,
  };
});

vi.mock('../components/EditorPane', () => ({
  EditorPane: ({ source }: { source: string }) => {
    editorPaneMock.source = source;
    editorPaneMock.renderCount += 1;
    return null;
  },
}));

vi.mock('../components/WysiwygEditorPane', () => ({
  WysiwygEditorPane: () => null,
}));

vi.mock('../components/SettingsPage', () => ({
  SettingsPage: () => (
    <div className="settings-overlay" data-testid="settings-page-stub">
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
  return Promise.resolve();
}

describe('AppLayout update flow', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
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
      name: path.split('/').pop() ?? '未命名',
      content: '# 系统打开文件',
      dirty: false,
      lastSavedContent: '# 系统打开文件',
      fileType: 'markdown',
    }));
    editorPaneMock.source = '';
    editorPaneMock.renderCount = 0;
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  // #202：通过真实 AppLayout → useSession → reducer 启动入口验证偏好，不 mock 会话。
  it('#202: disabled restore skips saved tabs, preserves recent files and blocks legacy reopen', async () => {
    updateSettings({ reopenLastFile: false });
    const saved: OpenedFile = { path: '/synthetic/saved.md', name: 'saved.md', content: '# Saved', lastSavedContent: '# Saved', dirty: false, fileType: 'markdown' };
    const recentFiles = [{ path: saved.path, name: saved.name, openedAt: 123 }];
    saveSession({ tabs: [{ id: 'saved', file: saved, editorMode: 'source', rightPanelMode: 'none', draftPersisted: true, isPlaceholder: false }], activeTabId: 'saved', recentFiles });
    setLastOpenedPath(saved.path);
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(host.querySelector('.recent-page')).not.toBeNull();
    expect(loadSession().tabs.every((tab) => tab.isPlaceholder)).toBe(true);
    expect(loadSession().recentFiles).toEqual(recentFiles);
    expect(fileServiceMock.openPath).not.toHaveBeenCalled();
    // 重新打开开关只影响下次启动，不能在当前欢迎页突然打开旧文件。
    await act(async () => { updateSettings({ reopenLastFile: true }); });
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(fileServiceMock.openPath).not.toHaveBeenCalled();
    expect(host.querySelector('.recent-page')).not.toBeNull();
  });

  it('#202: default restore keeps tabs and disabling it does not close the current session', async () => {
    const saved: OpenedFile = { path: '/synthetic/default.md', name: 'default.md', content: '# Default', lastSavedContent: '# Default', dirty: false, fileType: 'markdown' };
    saveSession({ tabs: [{ id: 'default', file: saved, editorMode: 'source', rightPanelMode: 'none', draftPersisted: true, isPlaceholder: false }], activeTabId: 'default', recentFiles: [] });
    await act(async () => { root.render(<AppLayout />); });
    expect(editorPaneMock.source).toBe(saved.content);
    await act(async () => { updateSettings({ reopenLastFile: false }); });
    await act(async () => { vi.advanceTimersByTime(1000); });
    expect(editorPaneMock.source).toBe(saved.content);
    expect(loadSession().tabs[0].file).toEqual(saved);
  });

  it('#202: legacy single-file recovery still works when enabled', async () => {
    setLastOpenedPath('/synthetic/legacy.md');
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/synthetic/legacy.md', 'UTF-8');
  });

  it('#202: closing the last restored tab does not reopen the legacy path', async () => {
    const saved: OpenedFile = { path: '/synthetic/closed.md', name: 'closed.md', content: '# Closed', lastSavedContent: '# Closed', dirty: false, fileType: 'markdown' };
    saveSession({ tabs: [{ id: 'closed', file: saved, editorMode: 'source', rightPanelMode: 'none', draftPersisted: true, isPlaceholder: false }], activeTabId: 'closed', recentFiles: [] });
    setLastOpenedPath(saved.path);
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true })); });
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(host.querySelector('.recent-page')).not.toBeNull();
    expect(fileServiceMock.openPath).not.toHaveBeenCalled();
  });

  it('#202: disabled restore does not block an explicit system-open path', async () => {
    updateSettings({ reopenLastFile: false });
    setLastOpenedPath('/synthetic/old.md');
    tauriCoreMock.invoke.mockImplementation(async (command: string) => command === 'pending_opened_paths' ? ['/synthetic/requested.md'] : []);
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2000); });
    expect(fileServiceMock.openPath).toHaveBeenCalledTimes(1);
    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/synthetic/requested.md', 'UTF-8');
  });

  for (const first of ['window', 'tab'] as const) {
    it(`keeps the first ${first} close confirmation when a second close arrives`, async () => {
      localStorage.clear();
      updateSettings({ autoSave: false, reopenLastFile: true });
      const draft: OpenedFile = { path: '', name: 'draft.md', content: '# Draft', lastSavedContent: '', dirty: true, fileType: 'markdown' };
      saveSession({ tabs: [{ id: 'draft', file: draft, editorMode: 'source', rightPanelMode: 'none', draftPersisted: true, isPlaceholder: false }], activeTabId: 'draft', recentFiles: [] });
      await act(async () => { root.render(<AppLayout />); });
      await act(async () => { await vi.dynamicImportSettled(); });
      const callback = tauriEventMock.listen.mock.calls.find(([name]) => name === 'request:confirm-close')?.[1] as ((event: { payload: { label: string } }) => Promise<void>) | undefined;
      expect(callback).toBeTypeOf('function');
      const requestWindowClose = () => { void callback!({ payload: { label: 'main' } }); };
      const requestTabClose = () => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'w', ctrlKey: true, bubbles: true }));
      await act(async () => {
        if (first === 'window') requestWindowClose();
        else requestTabClose();
      });
      expect(host.querySelector('.confirm-close-dialog')).not.toBeNull();
      // A second close request must not steal the existing confirmation's resolver.
      await act(async () => {
        if (first === 'window') requestTabClose();
        else requestWindowClose();
      });
      if (first === 'tab') {
        // The original tab dialog's discard closes only the tab, never the window.
        await act(async () => { host.querySelector<HTMLButtonElement>('.confirm-close-dialog .danger-action-button')!.click(); });
        expect(host.querySelector('.confirm-close-dialog')).toBeNull();
        expect(host.querySelector('.tabbar-tab [data-dirty]')).toBeNull();
        expect(tauriCoreMock.invoke).not.toHaveBeenCalledWith('confirm_close');
        await act(async () => { requestWindowClose(); });
        expect(tauriCoreMock.invoke).toHaveBeenCalledWith('confirm_close');
        return;
      }
      await act(async () => { host.querySelector<HTMLButtonElement>('.confirm-close-dialog .secondary-action-button')!.click(); });
      expect(host.querySelector('.confirm-close-dialog')).toBeNull();
      expect(host.querySelector('.tabbar-tab [data-dirty]')).not.toBeNull();
      expect(tauriCoreMock.invoke).not.toHaveBeenCalledWith('confirm_close');
      // Cancellation must release the actual window-close flow, including its re-entry gate.
      await act(async () => { requestWindowClose(); });
      expect(host.querySelector('.confirm-close-dialog')).not.toBeNull();
      await act(async () => { host.querySelector<HTMLButtonElement>('.confirm-close-dialog .danger-action-button')!.click(); });
      expect(tauriCoreMock.invoke).toHaveBeenCalledWith('confirm_close');
      expect(fileServiceMock.saveFile).not.toHaveBeenCalled();
    });
  }

  // #179：真实 useSession/reducer；只延迟 IO，验证晚返回不会替换新打开的标签。
  for (const mode of ['manual', 'autosave', 'saveAs'] as const) {
    it(`#179 ${mode}: saving A then opening B keeps both documents bound to their tabs`, async () => {
      localStorage.clear();
      updateSettings({ autoSave: mode === 'autosave', reopenLastFile: false });
      const a: OpenedFile = { path: '/synthetic/a.md', name: 'a.md', content: '# A draft', lastSavedContent: '# A', dirty: true, fileType: 'markdown' };
      const b: OpenedFile = { path: '/synthetic/b.md', name: 'b.md', content: '# B', lastSavedContent: '# B', dirty: false, fileType: 'markdown' };
      saveSession({ tabs: [{ id: 'A', file: a, editorMode: 'source', rightPanelMode: 'none', draftPersisted: true, isPlaceholder: false }], activeTabId: 'A', recentFiles: [] });
      let finishSave!: (file: OpenedFile) => void;
      const delayedSave = vi.fn(() => new Promise<OpenedFile>((resolve) => { finishSave = resolve; }));
      fileServiceMock.saveFile.mockImplementation(delayedSave);
      fileServiceMock.saveFileAs.mockImplementation(delayedSave);
      fileServiceMock.openFile.mockResolvedValue(b);
      await act(async () => { root.render(<AppLayout />); });
      await act(async () => {
        if (mode === 'autosave') vi.advanceTimersByTime(800);
        else window.dispatchEvent(new KeyboardEvent('keydown', { key: 's', metaKey: true, shiftKey: mode === 'saveAs', bubbles: true }));
      });
      expect(delayedSave).toHaveBeenCalledTimes(1);
      await act(async () => { window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', metaKey: true, bubbles: true })); });
      await act(async () => { finishSave({ ...a, path: mode === 'saveAs' ? '/synthetic/a-copy.md' : a.path, dirty: false, lastSavedContent: a.content }); });
      await act(async () => { vi.advanceTimersByTime(801); });
      const persisted = loadSession();
      const active = persisted.tabs.find((tab) => tab.id === persisted.activeTabId)!;
      expect(active.file.path).toBe(b.path);
      expect(active.file.content).toBe('# B');
      expect(persisted.tabs.find((tab) => tab.id === 'A')!.file.dirty).toBe(false);
    });
  }

  it('downloads detected updates silently before showing the restart button', async () => {
    let resolveDownload: () => void = () => {};
    const availableUpdate = {
      status: 'available',
      version: '0.3.11',
      body: '',
      update: {},
    } as Extract<UpdateCheckResult, { status: 'available' }>;
    updateServiceMock.checkForAppUpdate.mockResolvedValue(availableUpdate);
    updateServiceMock.downloadAppUpdate.mockImplementation(() => new Promise((resolve) => {
      resolveDownload = resolve;
    }));

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(2600);
      await flushPromises();
    });

    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(1);
    expect(updateServiceMock.downloadAppUpdate).toHaveBeenCalledTimes(1);
    // ISS-72：修复后 download 必须传 onProgress 回调（让进度事件进入状态机）。
    expect(updateServiceMock.downloadAppUpdate.mock.calls[0]).toHaveLength(2);
    expect(typeof updateServiceMock.downloadAppUpdate.mock.calls[0][1]).toBe('function');
    expect(host.textContent).not.toContain('重启更新');

    await act(async () => {
      resolveDownload();
      await flushPromises();
    });

    expect(host.textContent).toContain('重启更新');
  });

  // ISS-72：下载过程中 onProgress 回调应更新 Toolbar / AboutSection 文案。
  it('updates toolbar and message with download progress', async () => {
    let triggerProgress: (event: { event: 'Started' | 'Progress' | 'Finished'; data?: { contentLength?: number; chunkLength?: number } }) => void = () => {};
    const availableUpdate = {
      status: 'available',
      version: '0.5.0',
      update: {},
    } as Extract<UpdateCheckResult, { status: 'available' }>;
    updateServiceMock.checkForAppUpdate.mockResolvedValue(availableUpdate);
    updateServiceMock.downloadAppUpdate.mockImplementation(async (update, onProgress) => {
      void update;
      onProgress?.({ status: 'downloading', downloadedBytes: 0, totalBytes: 100, percent: 0 });
      await new Promise<void>((resolve) => {
        triggerProgress = (event) => {
          onProgress?.({
            status: event.event === 'Started' ? 'downloading' : event.event === 'Finished' ? 'ready' : 'downloading',
            downloadedBytes: event.event === 'Progress' ? (event.data?.chunkLength ?? 0) : 0,
            totalBytes: 100,
            percent: event.event === 'Progress' ? 50 : event.event === 'Finished' ? 100 : 0,
          });
          if (event.event === 'Finished') resolve();
        };
      });
    });

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(2600);
      await flushPromises();
    });

    expect(host.textContent).toContain('下载中 0%');

    await act(async () => {
      triggerProgress({ event: 'Progress', data: { chunkLength: 50 } });
      await flushPromises();
    });

    expect(host.textContent).toContain('下载中 50%');

    await act(async () => {
      triggerProgress({ event: 'Finished' });
      await flushPromises();
    });

    expect(host.textContent).toContain('重启更新');
  });

  // ISS-72：下载挂起超过 5 分钟应自动切到 error 状态。
  it('times out and surfaces a localized error when download hangs', async () => {
    let resolveDownload: () => void = () => {};
    const availableUpdate = {
      status: 'available',
      version: '0.5.0',
      update: {},
    } as Extract<UpdateCheckResult, { status: 'available' }>;
    updateServiceMock.checkForAppUpdate.mockResolvedValue(availableUpdate);
    updateServiceMock.downloadAppUpdate.mockImplementation(() => new Promise((resolve) => {
      resolveDownload = resolve;
    }));

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(2600);
      await flushPromises();
    });

    // 5 分钟超时触发
    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000);
      await flushPromises();
    });

    // Toolbar 在 error 阶段显示「重试下载」按钮 + tooltip 携带本地化错误文案。
    // 错误 message 通过 title 属性挂在 button 上，hover 才可见。
    const updateButton = host.querySelector<HTMLButtonElement>('button.toolbar-update-button.error');
    expect(updateButton).toBeTruthy();
    expect(updateButton?.getAttribute('title') ?? '').toMatch(/超时/);
    expect(host.textContent).toContain('重试下载');
    // 防止 leak
    resolveDownload();
  });

  // ISS-99：超时后点重试,旧下载尝试的 onProgress 仍挂在跑着的 Rust 下载流上
  // (Tauri updater 的 update.download 无法中途取消),会继续往同一个 downloading
  // state 写进度。版本守卫无法区分同版本的两次尝试,导致进度交错回退(1%→22%→2%→23%)。
  // per-attempt token 守卫后,旧尝试的陈旧进度事件必须被忽略。
  it('ignores stale progress from the previous attempt after a timeout retry', async () => {
    let attempt1OnProgress: (p: UpdateProgress) => void = () => {};
    let attempt2OnProgress: (p: UpdateProgress) => void = () => {};
    let resolveAttempt1: () => void = () => {};
    let resolveAttempt2: () => void = () => {};
    let downloadCallCount = 0;
    const availableUpdate = {
      status: 'available',
      version: '0.6.5',
      update: {},
    } as Extract<UpdateCheckResult, { status: 'available' }>;
    updateServiceMock.checkForAppUpdate.mockResolvedValue(availableUpdate);
    updateServiceMock.downloadAppUpdate.mockImplementation(async (_update, onProgress) => {
      downloadCallCount += 1;
      if (downloadCallCount === 1) {
        attempt1OnProgress = onProgress!;
        onProgress?.({ status: 'downloading', downloadedBytes: 10, totalBytes: 100, percent: 10 });
        await new Promise<void>((resolve) => { resolveAttempt1 = resolve; });
        return;
      }
      attempt2OnProgress = onProgress!;
      onProgress?.({ status: 'downloading', downloadedBytes: 1, totalBytes: 100, percent: 1 });
      await new Promise<void>((resolve) => { resolveAttempt2 = resolve; });
    });

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(2600);
      await flushPromises();
    });

    // attempt#1 已发 10%
    expect(updateServiceMock.downloadAppUpdate).toHaveBeenCalledTimes(1);
    expect(host.textContent).toContain('下载中 10%');

    // 5 分钟超时 → error 态 + 「重试下载」按钮
    await act(async () => {
      vi.advanceTimersByTime(5 * 60 * 1000);
      await flushPromises();
    });
    expect(host.textContent).toContain('重试下载');

    // 点重试 → attempt#2 启动,发 1%
    const retryButton = host.querySelector<HTMLButtonElement>('button.toolbar-update-button.error');
    expect(retryButton).toBeTruthy();
    await act(async () => {
      retryButton!.click();
      await flushPromises();
    });
    expect(updateServiceMock.downloadAppUpdate).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('下载中 1%');

    // attempt#2 正常单调推进到 2%
    await act(async () => {
      attempt2OnProgress({ status: 'downloading', downloadedBytes: 2, totalBytes: 100, percent: 2 });
      await flushPromises();
    });
    expect(host.textContent).toContain('下载中 2%');

    // BUG 条件:attempt#1 那条仍跑着的 Rust 下载流发来陈旧进度(22%)—— 必须被忽略,不回退
    await act(async () => {
      attempt1OnProgress({ status: 'downloading', downloadedBytes: 22, totalBytes: 100, percent: 22 });
      await flushPromises();
    });
    expect(host.textContent).toContain('下载中 2%');
    expect(host.textContent).not.toContain('下载中 22%');

    // 旧流最终 Finished 时,downloadAppUpdate 内部会发 status:'ready'(percent:100)。
    // 这同样是陈旧事件,必须被 attempt 令牌拦截——不能把界面翻成「下载中 100%」。
    await act(async () => {
      attempt1OnProgress({ status: 'ready', downloadedBytes: 100, totalBytes: 100, percent: 100 });
      await flushPromises();
    });
    expect(host.textContent).toContain('下载中 2%');
    expect(host.textContent).not.toContain('下载中 100%');

    // 防 leak:放行两个挂起的下载 promise
    resolveAttempt1();
    resolveAttempt2();
  });

  it('keeps a pending automatic check alive after marking it started', async () => {
    let resolveCheck!: (result: UpdateCheckResult) => void;
    updateServiceMock.checkForAppUpdate.mockImplementationOnce(() => new Promise((resolve) => { resolveCheck = resolve; }));
    updateServiceMock.downloadAppUpdate.mockResolvedValue(undefined);
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2600); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(1);
    await act(async () => {
      resolveCheck({ status: 'available', version: '0.9.0', update: {} as Update });
      await flushPromises();
    });
    expect(updateServiceMock.downloadAppUpdate).toHaveBeenCalledTimes(1);
  });

  it('retries an asynchronous automatic check failure after 45 seconds', async () => {
    let resolveCheck!: (result: UpdateCheckResult) => void;
    updateServiceMock.checkForAppUpdate
      .mockImplementationOnce(() => new Promise((resolve) => { resolveCheck = resolve; }))
      .mockResolvedValueOnce({ status: 'not-available' });
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2600); });
    await act(async () => { resolveCheck({ status: 'error', message: 'synthetic timeout' }); });
    await act(async () => { vi.advanceTimersByTime(45_000); await flushPromises(); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it('disabling auto update ignores a pending result and cancels the retry', async () => {
    let resolveCheck!: (result: UpdateCheckResult) => void;
    updateServiceMock.checkForAppUpdate.mockImplementationOnce(() => new Promise((resolve) => { resolveCheck = resolve; }));
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2600); });
    await act(async () => { updateSettings({ autoUpdateCheck: false }); });
    await act(async () => { resolveCheck({ status: 'available', version: '0.9.0', update: {} as Update }); });
    expect(updateServiceMock.downloadAppUpdate).not.toHaveBeenCalled();

    updateServiceMock.checkForAppUpdate.mockResolvedValueOnce({ status: 'error', message: 'synthetic timeout' });
    await act(async () => { updateSettings({ autoUpdateCheck: true }); });
    await act(async () => { vi.advanceTimersByTime(2600); await flushPromises(); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
    await act(async () => { updateSettings({ autoUpdateCheck: false }); });
    await act(async () => { vi.advanceTimersByTime(45_000); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it('restarts a pending check after a locale change without applying its stale result', async () => {
    let resolveCheck!: (result: UpdateCheckResult) => void;
    updateServiceMock.checkForAppUpdate
      .mockImplementationOnce(() => new Promise((resolve) => { resolveCheck = resolve; }))
      .mockResolvedValueOnce({ status: 'not-available' });
    await act(async () => { root.render(<AppLayout />); });
    await act(async () => { vi.advanceTimersByTime(2600); });
    await act(async () => { updateSettings({ locale: 'en-US' }); });
    await act(async () => { resolveCheck({ status: 'available', version: '0.9.0', update: {} as Update }); });
    expect(updateServiceMock.downloadAppUpdate).not.toHaveBeenCalled();
    await act(async () => { vi.advanceTimersByTime(2600); await flushPromises(); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  // ISS-72：Rust 端抛网络错误应显示本地化文案（而非英文原文）。
  it('shows a localized error message when download throws a network error', async () => {
    const networkError = new Error('network unreachable');
    const availableUpdate = {
      status: 'available',
      version: '0.5.0',
      update: {},
    } as Extract<UpdateCheckResult, { status: 'available' }>;
    updateServiceMock.checkForAppUpdate.mockResolvedValue(availableUpdate);
    updateServiceMock.downloadAppUpdate.mockRejectedValue(networkError);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      vi.advanceTimersByTime(2600);
      await flushPromises();
    });

    const updateButton = host.querySelector<HTMLButtonElement>('button.toolbar-update-button.error');
    expect(updateButton).toBeTruthy();
    expect(updateButton?.getAttribute('title') ?? '').toMatch(/网络/);
    expect(updateButton?.getAttribute('title') ?? '').not.toContain('network unreachable');
  });

  // ISS-72：自动检查开关关闭后再次打开应能重触发检查（用 state 而非 ref）。
  it('re-triggers auto update check when the setting is toggled off and back on', async () => {
    updateServiceMock.checkForAppUpdate.mockResolvedValue({ status: 'not-available' });

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    // 第一次自动检查：默认 autoUpdateCheck=true → 2600ms 后触发
    await act(async () => {
      vi.advanceTimersByTime(2600);
      await flushPromises();
    });

    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(1);

    await act(async () => { updateSettings({ autoUpdateCheck: false }); });
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(1);
    await act(async () => { updateSettings({ autoUpdateCheck: true }); });
    await act(async () => { vi.advanceTimersByTime(2600); await flushPromises(); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
    await act(async () => { vi.advanceTimersByTime(60_000); });
    expect(updateServiceMock.checkForAppUpdate).toHaveBeenCalledTimes(2);
  });

  it('opens a file path delivered by the desktop system open event', async () => {
    tauriCoreMock.invoke.mockResolvedValue(['/tmp/系统打开.md']);

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
      await flushPromises();
    });

    expect(tauriEventMock.listen).toHaveBeenCalledWith('opened-paths', expect.any(Function));
    expect(fileServiceMock.openPath).toHaveBeenCalledWith('/tmp/系统打开.md', 'UTF-8');
  });

  it('passes the current HTML source into the source editor from the WYSIWYG pane', async () => {
    const source = '<!doctype html><html><body><h1>材料</h1><table><tr><td>正文</td></tr></table></body></html>';
    fileServiceMock.openFile.mockResolvedValue({
      path: '/tmp/materials.html',
      name: 'materials.html',
      content: source,
      dirty: false,
      lastSavedContent: source,
      fileType: 'html',
    });

    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'o', metaKey: true }));
      await flushPromises();
      await flushPromises();
    });

    const sourceButton = host.querySelector<HTMLButtonElement>('button[aria-label="源码模式"]');
    expect(sourceButton).toBeTruthy();

    await act(async () => {
      sourceButton?.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      await flushPromises();
      await flushPromises();
    });

    expect(editorPaneMock.renderCount).toBeGreaterThan(0);
    expect(editorPaneMock.source).toBe(source);
  });
});

describe('AppLayout settings first-open', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.clearAllMocks();
  });

  it('preloads the settings chunk immediately on mount, without a 500ms delay', async () => {
    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    /* No timer advancement — the preload must already be in flight. */
    expect(host.querySelector('.settings-overlay')).toBeNull();
  });

  it('renders the real settings page on the first frame after opening, not the skeleton fallback', async () => {
    await act(async () => {
      root.render(<AppLayout />);
      await flushPromises();
    });

    const settingsButton = host.querySelector<HTMLButtonElement>('button[aria-label="设置"]');
    expect(settingsButton).not.toBeNull();

    /* After the preload Promise resolves and the click is flushed, the
       settings overlay must be in the DOM with the real content rather than
       the SettingsPageFallback skeleton. */
    await act(async () => {
      settingsButton!.click();
      /* Multiple microtask flushes to settle: dynamic import → Suspense
         resolve → React commit. */
      for (let i = 0; i < 5; i += 1) {
        await flushPromises();
      }
    });

    const overlay = host.querySelector('.settings-overlay');
    expect(overlay).not.toBeNull();
    expect(overlay!.classList.contains('settings-overlay--loading')).toBe(false);
    expect(host.querySelector('[data-testid="settings-page-stub"]')).not.toBeNull();
    expect(host.textContent).toContain('settings-page-content');
  });
});

// ============================================================================
// ISS-191 Wave 2-A：主题运行时接入
// 复用本文件已验证工作的 mock 集；用真实 settingsService 写 themeId，让 useSettings
// 自然读到，避免 vi.mock 整个 hook 引入额外污染。
// ============================================================================

describe('AppLayout ISS-191 主题运行时接入', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    host = document.createElement('div');
    document.body.append(host);
    root = createRoot(host);
    tauriWindowMock.onDragDropEvent.mockResolvedValue(vi.fn());
    tauriWindowMock.setTitle.mockResolvedValue(undefined);
    tauriCoreMock.invoke.mockResolvedValue([]);
    tauriEventMock.listen.mockResolvedValue(vi.fn());
    fileServiceMock.openFile.mockResolvedValue(null);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    document.documentElement.dataset.theme = '';
    document.documentElement.style.colorScheme = '';
    // 重置 settings 到稳定起点
    const { updateSettings } = await import('../services/settingsService');
    updateSettings({ themeId: 'builtin:light', customThemePresets: [], disabledThemePresetIds: [] });
  });

  it('1. builtin:dark 时根 div 内联 style 携带 dark 主题的 CSS 变量', async () => {
    const { updateSettings } = await import('../services/settingsService');
    const { BUILT_IN_THEME_PRESETS } = await import('../services/themePresets');
    const dark = BUILT_IN_THEME_PRESETS.find((p) => p.id === 'builtin:dark')!;
    updateSettings({ themeId: 'builtin:dark' });

    await act(async () => {
      root.render(<AppLayout />);
      await Promise.resolve();
    });

    const layoutEl = host.querySelector<HTMLDivElement>('.app-layout');
    expect(layoutEl).not.toBeNull();
    const inlineStyle = layoutEl!.getAttribute('style') ?? '';
    for (const [key, value] of Object.entries(dark.variables)) {
      expect(inlineStyle, `${key}=${value} 应出现在内联 style`).toContain(`${key}: ${value}`);
    }
    expect(inlineStyle).toMatch(/font-size:\s*100%/);
  });

  it('2. isDark 映射：6 套主题逐一验证 dataset.theme / colorScheme', async () => {
    const { updateSettings } = await import('../services/settingsService');
    for (const id of ['builtin:light', 'builtin:dark', 'builtin:sepia', 'builtin:sage', 'builtin:ink', 'builtin:classic']) {
      updateSettings({ themeId: id });
      await act(async () => {
        root.render(<AppLayout />);
        await Promise.resolve();
      });
      const expected = id === 'builtin:dark' || id === 'builtin:ink' ? 'dark' : 'light';
      expect(document.documentElement.dataset.theme, `${id} → dataset.theme`).toBe(expected);
      expect(document.documentElement.style.colorScheme, `${id} → colorScheme`).toBe(expected);
    }
  });

  it('3. themeId 找不到时 fallback builtin:light', async () => {
    const { updateSettings } = await import('../services/settingsService');
    const { BUILT_IN_THEME_PRESETS, DEFAULT_THEME_ID } = await import('../services/themePresets');
    const light = BUILT_IN_THEME_PRESETS.find((p) => p.id === DEFAULT_THEME_ID)!;
    updateSettings({ themeId: 'does:not-exist' as never });

    await act(async () => {
      root.render(<AppLayout />);
      await Promise.resolve();
    });

    const layoutEl = host.querySelector<HTMLDivElement>('.app-layout');
    expect(layoutEl).not.toBeNull();
    const inlineStyle = layoutEl!.getAttribute('style') ?? '';
    for (const [key, value] of Object.entries(light.variables)) {
      expect(inlineStyle, `fallback 应注入 light.${key}`).toContain(`${key}: ${value}`);
    }
    expect(document.documentElement.dataset.theme).toBe('light');
    expect(document.documentElement.style.colorScheme).toBe('light');
  });

  it('4. <style data-folia-theme> 渲染 elementCss：builtin:classic 注入 serif body（ISS-216:需内测激活）', async () => {
    const { updateSettings } = await import('../services/settingsService');
    const { BUILT_IN_THEME_PRESETS } = await import('../services/themePresets');
    const { activateBetaLicenseCode } = await import('../services/licenseService');
    const classic = BUILT_IN_THEME_PRESETS.find((p) => p.id === 'builtin:classic')!;
    // ISS-216:古典为内测专属——未激活时运行时守卫回退 light,先断言回退,
    // 再激活内测断言正常注入。
    updateSettings({ themeId: 'builtin:classic' });
    await act(async () => {
      root.render(<AppLayout />);
      await Promise.resolve();
    });
    const fallbackStyle = host.querySelector<HTMLStyleElement>('style[data-folia-theme]');
    expect(fallbackStyle?.textContent ?? '').not.toContain('--font-serif-reading');
    updateSettings({ license: activateBetaLicenseCode('YWXLAW').license });

    await act(async () => {
      root.render(<AppLayout />);
      await Promise.resolve();
    });

    const styleEl = host.querySelector<HTMLStyleElement>('style[data-folia-theme]');
    expect(styleEl).not.toBeNull();
    if (classic.elementCss) {
      expect(styleEl!.textContent).toContain('--font-serif-reading');
    }
  });

  it('5. 自定义主题 css 走同一 <style data-folia-theme> 通道', async () => {
    const { updateSettings } = await import('../services/settingsService');
    const customCss = '.app-layout { background: oklch(50% 0.1 200); }';
    updateSettings({
      themeId: 'custom:test',
      customThemePresets: [
        {
          id: 'custom:test',
          name: 'Test',
          css: customCss,
          createdAt: new Date().toISOString(),
        },
      ],
      disabledThemePresetIds: [],
    });

    await act(async () => {
      root.render(<AppLayout />);
      await Promise.resolve();
    });

    const styleEl = host.querySelector<HTMLStyleElement>('style[data-folia-theme]');
    expect(styleEl).not.toBeNull();
    expect(styleEl!.textContent).toContain(customCss);
  });

  it('6. 根 div 不再带 data-theme={settings.theme} 重复属性', async () => {
    const { updateSettings } = await import('../services/settingsService');
    updateSettings({ themeId: 'builtin:dark' });

    await act(async () => {
      root.render(<AppLayout />);
      await Promise.resolve();
    });

    const layoutEl = host.querySelector<HTMLDivElement>('.app-layout');
    expect(layoutEl).not.toBeNull();
    expect(layoutEl!.hasAttribute('data-theme')).toBe(false);
    expect(document.documentElement.dataset.theme).toBe('dark');
  });
});
