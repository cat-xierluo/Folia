// @vitest-environment jsdom
// ISS-199:useSession 跨窗口事件监听 effect 原以 [state.tabs] 为依赖——打字
// 每键都触发 unlisten + 动态 import + 重新 listen,监听空窗期可能丢
// window:closed / tab:merge-back 事件。修复后依赖收敛,重渲染不重绑。
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useSession } from './useSession';
import type { OpenedFile } from '../types/document';

const listenSpies = vi.hoisted(() => ({
  onTabMergeBack: vi.fn().mockReturnValue(vi.fn()),
  onWindowClosed: vi.fn().mockReturnValue(vi.fn()),
  onSessionFullSync: vi.fn().mockReturnValue(vi.fn()),
  onTabDropRequested: vi.fn().mockReturnValue(vi.fn()),
  broadcastFullSync: vi.fn(),
  mergeBackTab: vi.fn(),
  tearOffTabToWindow: vi.fn(),
  makeTabWindowLabel: vi.fn(() => 'tab-window-synthetic'),
  syncWindowTabIds: vi.fn(),
  closeTabWindow: vi.fn(),
  detectCurrentWindowLabel: vi.fn().mockReturnValue('main'),
  detectCurrentWindowTabIds: vi.fn().mockReturnValue([] as string[]),
}));

vi.mock('../services/tabWindowService', () => listenSpies);

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

// 经 props 传入真 useRef(react-hooks/immutability 只豁免 useRef 返回值,
// 手写 { current } 字面量不识别)。
const sessionProbeRef: { current: ReturnType<typeof useSession> | null } = { current: null };

function Probe({ bump }: { bump: number }) {
  void bump;
  const session = useSession();
  // react-hooks 规则:渲染期不得写 ref/外部变量,经 effect 同步 probe。
  useEffect(() => {
    sessionProbeRef.current = session;
  }, [session]);
  return null;
}

function makeFile(path: string): OpenedFile {
  return { path, name: path.split('/').pop() ?? 'x.md', content: 'c', dirty: false, lastSavedContent: 'c', fileType: 'markdown' };
}

describe('useSession ISS-199 监听不随 tabs 重绑', () => {
  let host: HTMLDivElement;
  let root: Root | null = null;

  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    listenSpies.detectCurrentWindowLabel.mockReturnValue('main');
    host = document.createElement('div');
    document.body.append(host);
  });

  afterEach(() => {
    act(() => root?.unmount());
    root = null;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    localStorage.clear();
    host.remove();
  });

  it('草稿无法持久化时拒绝撕出，不移除原标签', async () => {
    await act(async () => {
      root = createRoot(host);
      root.render(<Probe bump={0} />);
      await flushMicro();
    });
    const huge = '文'.repeat(2 * 1024 * 1024 + 1);
    await act(async () => {
      sessionProbeRef.current?.openInNewTab({ ...makeFile('/synthetic/large.md'), dirty: true, content: huge });
    });
    const id = sessionProbeRef.current!.activeTabId;
    await act(async () => {
      expect(await sessionProbeRef.current!.tearOffViaDrag(id)).toBe(false);
    });
    expect(listenSpies.tearOffTabToWindow).not.toHaveBeenCalled();
    expect(sessionProbeRef.current?.activeTab?.file.content === huge).toBe(true);
    expect(sessionProbeRef.current?.activeTabId).toBe(id);
  });

  it('开始移交后不能编辑原标签，建窗失败时恢复原位置且不撤销其他标签上的新输入', async () => {
    await act(async () => {
      root = createRoot(host);
      root.render(<Probe bump={0} />);
    });
    await act(async () => { sessionProbeRef.current!.openInNewTab(makeFile('/synthetic/a.md')); });
    const first = sessionProbeRef.current!.activeTab!;
    await act(async () => { sessionProbeRef.current!.openInNewTab(makeFile('/synthetic/b.md')); });
    const second = sessionProbeRef.current!.activeTab!;
    let reject!: (reason: Error) => void;
    listenSpies.tearOffTabToWindow.mockImplementationOnce(() => new Promise((_, rejectWindow) => {
      reject = rejectWindow;
    }));
    let moving!: Promise<boolean>;
    await act(async () => { moving = sessionProbeRef.current!.tearOffViaDrag(first.id); });
    expect(sessionProbeRef.current!.tabs.map((tab) => tab.id)).toEqual([second.id]);
    expect(sessionProbeRef.current!.prepareWindowClose(new Map())).toBe(false);
    await act(async () => {
      sessionProbeRef.current!.updateActiveFile((file) => ({ ...file, content: '新输入', dirty: true }));
    });
    await act(async () => {
      reject(new Error('模拟创建窗口失败'));
      expect(await moving).toBe(false);
    });
    expect(sessionProbeRef.current!.tabs.map((tab) => tab.id)).toEqual([first.id, second.id]);
    expect(sessionProbeRef.current!.activeFile.content).toBe('新输入');
    expect(localStorage.getItem('folia.session.v1.window.tab-window-synthetic')).toBeNull();
  });

  it('关闭前存储失败时不销毁已有备份，恢复写入后才能放弃草稿', async () => {
    await act(async () => {
      root = createRoot(host);
      root.render(<Probe bump={0} />);
    });
    await act(async () => {
      sessionProbeRef.current!.openInNewTab({ ...makeFile(''), content: '草稿', dirty: true });
      await flushMicro();
    });
    const tab = sessionProbeRef.current!.activeTab!;
    const discarded = new Map([[tab.id, tab.file]]);
    window.dispatchEvent(new Event('pagehide'));
    expect(localStorage.getItem('folia.session.v1')).toContain('草稿');
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    await act(async () => {
      expect(sessionProbeRef.current!.prepareWindowClose(discarded)).toBe(false);
    });
    expect(sessionProbeRef.current!.persistFailedAt).not.toBeNull();
    setItem.mockRestore();
    expect(sessionProbeRef.current!.prepareWindowClose(discarded)).toBe(true);
    window.dispatchEvent(new Event('pagehide'));
    expect(localStorage.getItem('folia.session.v1')).not.toContain('草稿');
  });

  it('独立窗口只在标签列表变化时同步 ID，输入正文不重复发送', async () => {
    vi.stubGlobal('__TAURI_INTERNALS__', {});
    listenSpies.detectCurrentWindowLabel.mockReturnValue('tab-window-synthetic');
    await act(async () => {
      root = createRoot(host);
      root.render(<Probe bump={0} />);
    });
    await act(async () => { sessionProbeRef.current!.openInNewTab(makeFile('/synthetic/one.md')); });
    expect(listenSpies.syncWindowTabIds).toHaveBeenLastCalledWith('tab-window-synthetic', [sessionProbeRef.current!.activeTabId]);
    listenSpies.syncWindowTabIds.mockClear();
    for (const content of ['变', '变化', '变化中']) {
      await act(async () => {
        sessionProbeRef.current!.updateActiveFile((file) => ({ ...file, content, dirty: true }));
      });
    }
    expect(listenSpies.syncWindowTabIds).not.toHaveBeenCalled();
    await act(async () => { sessionProbeRef.current!.newBlankTab(); });
    expect(listenSpies.syncWindowTabIds).toHaveBeenCalledTimes(1);
  });

  it('多轮 openInNewTab(state 变化)后,四个监听各只注册一次', async () => {
    await act(async () => {
      root = createRoot(host);
      root.render(<Probe bump={0} />);
      await flushMicro();
    });
    // 初始挂载:动态 import 完成后注册一次
    await act(async () => { await flushMicro(); });
    expect(listenSpies.onTabMergeBack).toHaveBeenCalledTimes(1);

    // 模拟用户连续打开多个 tab(state.tabs 每次变化)
    for (let i = 0; i < 3; i += 1) {
      await act(async () => {
        sessionProbeRef.current?.openInNewTab(makeFile(`/tmp/f${i}.md`));
        await flushMicro();
      });
    }

    // 修复前:每次 tabs 变化 → unlisten + 重新 listen(4 个监听 × 4 次)
    // 修复后:仅初始一次,重渲染经 stateRef 读最新 state
    expect(listenSpies.onTabMergeBack).toHaveBeenCalledTimes(1);
    expect(listenSpies.onWindowClosed).toHaveBeenCalledTimes(1);
    expect(listenSpies.onSessionFullSync).toHaveBeenCalledTimes(1);
    expect(listenSpies.onTabDropRequested).toHaveBeenCalledTimes(1);
  });
});

function flushMicro(): Promise<void> {
  return Promise.resolve().then(() => undefined).then(() => undefined);
}
