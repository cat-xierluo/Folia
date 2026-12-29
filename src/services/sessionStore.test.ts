// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  acceptTabTransfer,
  awaitTransferReceipt,
  loadSession,
  savedWindowLabels,
  storedSnapshot,
  saveSession,
  clearSession,
  SESSION_STORAGE_KEY,
  SESSION_PERSIST_MAX_BYTES,
  TransferUnconfirmedError,
} from './sessionStore';
import type { SessionState, PersistedSession } from '../types/session';
import { createEmptyFile, type OpenedFile } from '../types/document';

/**
 * 临时替换 globalThis.localStorage 为始终抛配额异常的 mock，返回还原函数。
 *
 * 注意：jsdom/vitest 环境下 Storage 实例上的 setItem 赋值 / defineProperty 会被
 * 静默忽略（实测 probe：own property 不存在、调用不走 mock），mock 必须整体替换
 * globalThis.localStorage。setupVitest.ts 的内存 storage 也是这么装进去的。
 */
function installThrowingStorage(): () => void {
  const throwing = {
    getItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
    setItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
    removeItem: () => { throw new DOMException('quota', 'QuotaExceededError'); },
    clear: () => { throw new DOMException('quota', 'QuotaExceededError'); },
    key: () => null,
    length: 0,
  };
  const real = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { value: throwing, configurable: true });
  return () => {
    if (real) Object.defineProperty(globalThis, 'localStorage', real);
  };
}

function makeTab(id: string, content = 'hello', dirty = false): SessionState['tabs'][number] {
  return {
    id,
    file: { ...createEmptyFile(), name: `${id}.md`, content, path: `/tmp/${id}.md`, dirty },
    editorMode: 'wysiwyg',
    rightPanelMode: 'none',
    draftPersisted: true,
    isPlaceholder: false,
  };
}

function makeDocxTab(id: string, docxHtml: string): SessionState['tabs'][number] {
  const file: OpenedFile = {
    ...createEmptyFile(),
    name: `${id}.docx`,
    path: `/tmp/${id}.docx`,
    fileType: 'docx',
    docxHtml,
  };
  return {
    id,
    file,
    editorMode: 'wysiwyg',
    rightPanelMode: 'none',
    draftPersisted: true,
    isPlaceholder: false,
  };
}

function emptySession(): SessionState {
  return { tabs: [], activeTabId: '', recentFiles: [] };
}

beforeEach(() => { localStorage.clear(); });
afterEach(() => { localStorage.clear(); });

describe('sessionStore.loadSession', () => {
  it('无存储时返回空会话', () => {
    expect(loadSession()).toEqual(emptySession());
  });

  it('正常读取并还原结构', () => {
    const session: SessionState = {
      tabs: [makeTab('a')],
      activeTabId: 'a',
      recentFiles: [{ path: '/tmp/a.md', name: 'a.md', openedAt: 1000 }],
    };
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ version: 1, ...session }));
    expect(loadSession()).toEqual(session);
  });

  it('损坏数据返回空会话且不抛异常', () => {
    localStorage.setItem(SESSION_STORAGE_KEY, '{ not json');
    expect(loadSession()).toEqual(emptySession());
  });

  it('version 不匹配返回空会话', () => {
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({ version: 99, tabs: [], activeTabId: '', recentFiles: [] }));
    expect(loadSession()).toEqual(emptySession());
  });
});

describe('窗口移交回执', () => {
  beforeEach(() => {
    vi.stubGlobal('navigator', { locks: {
      request: async (_name: string, work: () => unknown) => work(),
    } });
  });
  afterEach(() => { vi.unstubAllGlobals(); });

  it('目标会话超出上限时不留下回执或部分接收的草稿', () => {
    const first = makeTab('first', '保留原备份', true);
    const incoming = makeTab('incoming', 'x'.repeat(SESSION_PERSIST_MAX_BYTES + 1), true);
    const before = { ...emptySession(), tabs: [first], activeTabId: first.id };
    expect(saveSession(before)).toBe(true);
    const raw = storedSnapshot('main');
    const next = { ...before, tabs: [first, incoming], activeTabId: incoming.id };
    expect(saveSession(next, 'main', { transferReceipt: 'a' })).toBe(false);
    expect(storedSnapshot('main')).toBe(raw);
    expect(saveSession(next, 'main', { requireComplete: true })).toBe(false);
    expect(storedSnapshot('main')).toBe(raw);
  });

  it('只接受目标窗口和本次请求对应的回执，确认后的普通备份移除回执', async () => {
    const first = makeTab('tab', '新正文', true);
    const next = { ...emptySession(), tabs: [first], activeTabId: first.id };
    const ticket = { id: 'specific', expiresAt: Date.now() + 2000 };
    const done = vi.fn();
    const pending = awaitTransferReceipt('main', ticket, async () => {}).then(done);
    const receipt = JSON.stringify({ ...next, version: 1, transferReceipts: [ticket.id] });
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY + '.window.other', newValue: receipt }));
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: '{' }));
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: JSON.stringify({ ...next, version: 1, transferReceipts: ['old'] }) }));
    await Promise.resolve();
    expect(done).not.toHaveBeenCalled();
    await acceptTabTransfer(ticket, () => saveSession(next, 'main', { transferReceipt: ticket.id }));
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: storedSnapshot('main') }));
    await pending;
    expect(done).toHaveBeenCalledOnce();
    expect(loadSession()).toEqual(next);
    expect(saveSession(loadSession())).toBe(true);
    expect(JSON.parse(storedSnapshot('main')!)).not.toHaveProperty('transferReceipts');
  });

  it('两笔交接分别确认，重载、普通备份和配额不足都不覆盖未确认的回执', async () => {
    const one = { id: 'one', expiresAt: Date.now() + 3000 };
    const two = { id: 'two', expiresAt: Date.now() + 3000 };
    const a = makeTab('a', '来自第一窗口', true);
    const b = makeTab('b', '来自第二窗口', true);
    const first = { ...emptySession(), tabs: [a], activeTabId: a.id };
    const both = { ...first, tabs: [a, b], activeTabId: b.id };
    const pending = awaitTransferReceipt('main', one, async () => {});
    await acceptTabTransfer(one, () => saveSession(first, 'main', { transferReceipt: one.id }));
    const duplicate = vi.fn(() => false);
    await acceptTabTransfer(one, duplicate);
    expect(duplicate).not.toHaveBeenCalled();
    expect(saveSession(first)).toBe(true);
    const another = awaitTransferReceipt('main', two, async () => {});
    await acceptTabTransfer(two, () => saveSession(both, 'main', { transferReceipt: two.id }));
    expect(saveSession(loadSession())).toBe(true);
    const raw = storedSnapshot('main')!;
    expect(JSON.parse(raw).transferReceipts).toEqual([one.id, two.id]);
    const huge = makeTab('a', 'x'.repeat(SESSION_PERSIST_MAX_BYTES + 1), true);
    expect(saveSession({ ...both, tabs: [huge, { ...b, file: { ...b.file, content: '新编辑' } }] })).toBe(false);
    expect(storedSnapshot('main')).toBe(raw);
    // 第一笔通知丢失，第二笔的发送方只处理自己的回执。
    window.dispatchEvent(new StorageEvent('storage', {
      key: SESSION_STORAGE_KEY, newValue: JSON.stringify({ ...JSON.parse(raw), transferReceipts: [two.id] }),
    }));
    await another;
    expect(saveSession(both)).toBe(true);
    expect(JSON.parse(storedSnapshot('main')!).transferReceipts).toEqual([one.id]);
    window.dispatchEvent(new StorageEvent('storage', { key: SESSION_STORAGE_KEY, newValue: storedSnapshot('main') }));
    await pending;
    expect(saveSession(both)).toBe(true);
    expect(JSON.parse(storedSnapshot('main')!)).not.toHaveProperty('transferReceipts');
  });

  it('没有收到存储通知且清理标记失败，超时后仍以已落盘的正文为准', async () => {
    vi.useFakeTimers();
    const remove = vi.spyOn(localStorage, 'removeItem').mockImplementationOnce(() => { throw new Error('清理失败'); });
    try {
      const ticket = { id: 'cleanup', expiresAt: Date.now() + 4000 };
      const next = { ...emptySession(), tabs: [makeTab('doc', '已接收', true)], activeTabId: 'doc' };
      const pending = awaitTransferReceipt('main', ticket, async () => {});
      await acceptTabTransfer(ticket, () => saveSession(next, 'main', { transferReceipt: ticket.id }));
      await vi.advanceTimersByTimeAsync(800);
      expect(saveSession(next)).toBe(true);
      await vi.advanceTimersByTimeAsync(3200);
      await expect(pending).resolves.toBeUndefined();
      expect(remove).toHaveBeenCalledWith('folia.transfer.' + ticket.id);
      expect(loadSession()).toEqual(next);
    } finally {
      remove.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(['读取失败', '快照损坏', '取锁失败'])('%s 时不能将未知结果降级为拒收', async (failure) => {
    vi.useFakeTimers();
    const read = vi.spyOn(localStorage, 'getItem');
    try {
      const ticket = { id: failure, expiresAt: Date.now() + 4000 };
      const pending = awaitTransferReceipt('main', ticket, async () => {});
      const result = expect(pending).rejects.toBeInstanceOf(TransferUnconfirmedError);
      if (failure === '读取失败') {
        read.mockImplementation(() => { throw new DOMException('blocked', 'SecurityError'); });
      } else if (failure === '快照损坏') {
        localStorage.setItem(SESSION_STORAGE_KEY, '{');
      } else {
        vi.stubGlobal('navigator', { locks: { request: async () => { throw new Error('blocked'); } } });
      }
      await vi.advanceTimersByTimeAsync(8000);
      await result;
      read.mockRestore();
      expect(localStorage.getItem('folia.transfer.' + ticket.id)).toBe('pending');
    } finally {
      read.mockRestore();
      vi.useRealTimers();
    }
  });

  it('尚未确认的备份单独保存，超额后不被部分写入覆盖', () => {
    const draft = makeTab('pending', '原稿', true);
    const next = { ...emptySession(), transferBackups: [draft] };
    expect(saveSession(next)).toBe(true);
    expect(loadSession()).toEqual(next);
    const huge = makeTab('big', 'x'.repeat(SESSION_PERSIST_MAX_BYTES + 1), true);
    expect(saveSession({ ...next, tabs: [makeTab('a'), huge] })).toBe(false);
    expect(loadSession()).toEqual(next);
  });

  it('只压缩正常标签，干净的移交备份必须保留原版本，超限时拒绝交接', () => {
    const draft = makeTab('clean', '稿'.repeat(270000));
    const next = { ...emptySession(), tabs: [makeTab('disk', draft.file.content)], transferBackups: [draft] };
    expect(saveSession(next)).toBe(true);
    expect(loadSession().tabs[0].draftPersisted).toBe(false);
    expect(loadSession().transferBackups).toEqual([draft]);
    const before = storedSnapshot('main');
    const huge = makeTab('huge', 'x'.repeat(SESSION_PERSIST_MAX_BYTES + 1));
    expect(saveSession({ ...next, transferBackups: [huge] })).toBe(false);
    expect(storedSnapshot('main')).toBe(before);
  });

  it.each([true, false])('目标已接收时，回收窗口先转存成功凭据，转存失败保留原快照（失败=%s）', async (fail) => {
    const label = 'tab-window-receipt';
    const ticket = { id: 'handover', expiresAt: Date.now() + 4000 };
    const doc = { ...emptySession(), tabs: [makeTab('original', '接收稿', true)], activeTabId: 'original' };
    vi.useFakeTimers();
    try {
      const pending = awaitTransferReceipt(label, ticket, async () => {});
      await acceptTabTransfer(ticket, () => saveSession(doc, label, { transferReceipt: ticket.id }));
      const saved = storedSnapshot(label)!;
      expect(saved).toContain('接收稿');
      const set = vi.spyOn(localStorage, 'setItem');
      try {
        if (fail) set.mockImplementationOnce(() => { throw new DOMException('blocked', 'QuotaExceededError'); });
        clearSession(label, saved);
      } finally {
        set.mockRestore();
      }
      expect(storedSnapshot(label)).toBe(fail ? saved : null);
      expect(localStorage.getItem('folia.transfer.' + ticket.id)).toBe(fail ? 'claim' : 'ok');
      await vi.advanceTimersByTimeAsync(4000);
      await pending;
    } finally {
      vi.useRealTimers();
    }
    expect(localStorage.getItem('folia.transfer.' + ticket.id)).toBeNull();
  });

  it('只有接收快照落盘、窗口来不及回信时，源窗口也能识别正确的回执', async () => {
    const ticket = { id: 'interrupted', expiresAt: Date.now() + 1000 };
    const tab = makeTab('new', '完整副本', true);
    const next = { ...emptySession(), tabs: [tab], activeTabId: tab.id };
    await awaitTransferReceipt('main', ticket, async () => {
      expect(saveSession(next, 'main', { transferReceipt: ticket.id })).toBe(true);
      throw new Error('模拟快照提交后窗口关闭');
    });
    expect(loadSession()).toEqual(next);
    expect(localStorage.getItem('folia.transfer.' + ticket.id)).toBeNull();
  });

  it('源窗口已在锁内撤销凭据后，即使旧事件的截止时间尚未到也不接管', async () => {
    const ticket = { id: 'cancelled', expiresAt: Date.now() + 10000 };
    await expect(awaitTransferReceipt('main', ticket, async () => { throw new Error('send failed'); }))
      .rejects.toThrow('未确认');
    const accept = vi.fn(() => true);
    await acceptTabTransfer(ticket, accept);
    expect(accept).not.toHaveBeenCalled();
  });

  it('不支持跨窗口锁时不发送移交请求', async () => {
    vi.stubGlobal('navigator', {});
    const send = vi.fn();
    await expect(awaitTransferReceipt('main', { id: 'unavailable', expiresAt: Date.now() + 1000 }, send))
      .rejects.toThrow('不支持');
    expect(send).not.toHaveBeenCalled();
  });

  it('发送本身失败或等到截止仍无回执时拒绝移交', async () => {
    const ticket = { id: 'failed', expiresAt: Date.now() + 1000 };
    await expect(awaitTransferReceipt('main', ticket, async () => { throw new Error('send failed'); }))
      .rejects.toThrow('未确认');
    await expect(awaitTransferReceipt('main', { ...ticket, expiresAt: Date.now() }, async () => {}))
      .rejects.toThrow('未确认');
  });
});

describe('sessionStore.saveSession', () => {
  it('正常写入并可读回', () => {
    const session: SessionState = { tabs: [makeTab('a')], activeTabId: 'a', recentFiles: [] };
    saveSession(session);
    const raw = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)!) as PersistedSession;
    expect(raw.version).toBe(1);
    expect(raw.activeTabId).toBe('a');
    expect(loadSession()).toEqual(session);
  });

  it('大文件标签（content > 256KB）降级：draftPersisted=false、content 与 lastSavedContent 清空、path 保留', () => {
    const big = 'x'.repeat(256 * 1024 + 1);
    const session: SessionState = { tabs: [makeTab('big', big)], activeTabId: 'big', recentFiles: [] };
    saveSession(session);
    const raw = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)!) as PersistedSession;
    expect(raw.tabs[0].draftPersisted).toBe(false);
    expect(raw.tabs[0].file.content).toBe('');
    expect(raw.tabs[0].file.lastSavedContent).toBe('');
    expect(raw.tabs[0].file.path).toBe('/tmp/big.md');
  });

  it('docxHtml 一律剥离持久化（重启激活时从磁盘重转）', () => {
    const html = '<p>' + 'x'.repeat(300 * 1024) + '</p>';
    const session: SessionState = { tabs: [makeDocxTab('docx', html)], activeTabId: 'docx', recentFiles: [] };
    saveSession(session);
    const raw = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)!) as PersistedSession;
    expect(raw.tabs[0].file.docxHtml).toBeUndefined();
    expect(raw.tabs[0].draftPersisted).toBe(false);
    expect(raw.tabs[0].file.path).toBe('/tmp/docx.docx');
  });

  it('超过单标签阈值也保留未落盘的正文与撤销到原文所需的基线', () => {
    const content = '案'.repeat(270 * 1024);
    const dirty = makeTab('edited', content, true);
    dirty.file.lastSavedContent = '原文';
    const untitled = makeTab('untitled', content);
    untitled.file.path = '';
    const missing = { ...makeTab('missing', content), pathInvalid: true };
    const session = { ...emptySession(), tabs: [dirty, untitled, missing], activeTabId: dirty.id };
    expect(saveSession(session)).toBe(true);
    for (const tab of loadSession().tabs) {
      expect(tab.file.content.length).toBe(content.length);
      expect(tab.draftPersisted).toBe(true);
    }
    expect(loadSession()).toEqual(session);
  });

  it('单个标签均小于阈值，合计超预算时只降级可从磁盘重建的最大标签', () => {
    const dirty = makeTab('edited', '草'.repeat(250 * 1024), true);
    dirty.file.lastSavedContent = '稿'.repeat(250 * 1024);
    const tabs = [dirty, ...[240, 200, 190, 180].map((size) => {
      const tab = makeTab(String(size), 'x'.repeat(size * 1024));
      tab.file.lastSavedContent = tab.file.content;
      return tab;
    })];
    const session = { ...emptySession(), tabs, activeTabId: dirty.id };
    expect(JSON.stringify(session).length).toBeGreaterThan(SESSION_PERSIST_MAX_BYTES);
    expect(saveSession(session)).toBe(true);
    const result = loadSession();
    expect(result.tabs.filter((t) => !t.draftPersisted).map((t) => t.id)).toEqual(['240']);
    expect(result.tabs[0].file.content.length).toBe(dirty.file.content.length);
    expect(result.tabs[0]).toEqual(dirty);
    expect(tabs[1].file.content.length).toBe(240 * 1024);
    expect(localStorage.getItem(SESSION_STORAGE_KEY)!.length).toBeLessThanOrEqual(SESSION_PERSIST_MAX_BYTES);
  });

  it('不可重建的草稿超出预算时保留上一份可用快照并报告失败', () => {
    const previous = { ...emptySession(), tabs: [makeTab('last')], activeTabId: 'last' };
    expect(saveSession(previous)).toBe(true);
    const huge = makeTab('new', 'x'.repeat(SESSION_PERSIST_MAX_BYTES + 1), true);
    expect(saveSession({ ...previous, tabs: [huge] })).toBe(false);
    expect(loadSession()).toEqual(previous);
  });

  it('某个标签超预算时保留它的上次草稿，同时更新其余可容纳的草稿', () => {
    const large = makeTab('large', '上次可用草稿', true);
    const small = makeTab('small', '旧内容', true);
    const session = { ...emptySession(), activeTabId: small.id, tabs: [large, small] };
    expect(saveSession(session)).toBe(true);
    large.file.content = '文'.repeat(SESSION_PERSIST_MAX_BYTES + 1);
    small.file.content = '已补完的另一份草稿';
    expect(saveSession(session)).toBe(false);
    expect(loadSession().tabs.map((tab) => tab.file.content)).toEqual(['上次可用草稿', '已补完的另一份草稿']);
    expect(large.file.content.length).toBe(SESSION_PERSIST_MAX_BYTES + 1);
  });

  it('新超大草稿没有旧副本时仍备份其他草稿，不生成空正文占位', () => {
    const large = makeTab('large', '文'.repeat(SESSION_PERSIST_MAX_BYTES + 1), true);
    const small = makeTab('small', '可恢复', true);
    expect(saveSession({ ...emptySession(), activeTabId: large.id, tabs: [large, small] })).toBe(false);
    expect(loadSession()).toMatchObject({ activeTabId: small.id, tabs: [small] });
  });

  it('单个损坏标签不影响读取其余草稿，缺失保存基线可再次持久化', () => {
    const intact = makeTab('intact', '有效正文', true);
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
      ...emptySession(), version: 1, activeTabId: intact.id, tabs: [null, {}, {
        ...intact, file: { ...intact.file, lastSavedContent: undefined },
      }],
    }));
    const session = loadSession();
    expect(session.tabs).toEqual([{ ...intact, autoSaveGuard: 'conflict' }]);
    expect(saveSession(session)).toBe(true);
    expect(loadSession().tabs).toEqual(session.tabs);
  });

  it('未处理的冲突即使撤销到干净状态，也不能在持久化时丢掉原文和保护', () => {
    const tab = makeTab('conflict', '原'.repeat(270 * 1024));
    tab.autoSaveGuard = 'dismissed';
    expect(saveSession({ ...emptySession(), tabs: [tab], activeTabId: tab.id })).toBe(true);
    const restored = loadSession().tabs[0];
    expect(restored.file.content.length).toBe(tab.file.content.length);
    expect(restored.draftPersisted).toBe(true);
    expect(restored.autoSaveGuard).toBe('dismissed');
  });

  it('仅需首次写入前核对的干净大文件仍可从磁盘重建', () => {
    const tab = makeTab('clean', '大'.repeat(270 * 1024));
    tab.autoSaveGuard = 'verify';
    expect(saveSession({ ...emptySession(), tabs: [tab], activeTabId: tab.id })).toBe(true);
    const restored = loadSession().tabs[0];
    expect(restored.draftPersisted).toBe(false);
    expect(restored.file.content).toBe('');
    expect(restored.file.path).toBe(tab.file.path);
  });

  it('老版本剥离了 DOCX 预览但未标记降级，恢复时仍须重读', () => {
    const tab = makeDocxTab('doc', '');
    delete tab.file.docxHtml;
    localStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify({
      ...emptySession(), tabs: [tab], activeTabId: tab.id, version: 1,
    }));
    expect(loadSession().tabs[0].draftPersisted).toBe(false);
  });

  it('预算超限时保留 activeTabId 与最近文件', () => {
    const bigA = 'a'.repeat(700 * 1024);
    const bigB = 'b'.repeat(700 * 1024);
    const session: SessionState = {
      tabs: [makeTab('a', bigA), makeTab('b', bigB)],
      activeTabId: 'b',
      recentFiles: [{ path: '/tmp/b.md', name: 'b.md', openedAt: 1 }],
    };
    saveSession(session);
    const raw = JSON.parse(localStorage.getItem(SESSION_STORAGE_KEY)!) as PersistedSession;
    expect(raw.activeTabId).toBe('b');
    expect(raw.recentFiles).toHaveLength(1);
  });

  it('实际可用配额低于预算时可只缩减干净标签，完整保留其他草稿', () => {
    const setItem = vi.spyOn(localStorage, 'setItem').mockImplementationOnce(() => {
      throw new DOMException('quota', 'QuotaExceededError');
    });
    try {
      const dirty = makeTab('draft', '新改动', true);
      const clean = makeTab('clean', '原件'.repeat(1000));
      expect(saveSession({ ...emptySession(), tabs: [dirty, clean], activeTabId: dirty.id })).toBe(true);
      expect(setItem).toHaveBeenCalledTimes(2);
      const loaded = loadSession();
      expect(loaded.tabs[0]).toEqual(dirty);
      expect(loaded.tabs[1]).toMatchObject({ draftPersisted: false, file: { path: clean.file.path, content: '' } });
    } finally {
      setItem.mockRestore();
    }
  });

  it('localStorage 写失败（超限）返回 false 且不抛异常', () => {
    const restore = installThrowingStorage();
    try {
      expect(saveSession({ tabs: [makeTab('a')], activeTabId: 'a', recentFiles: [] })).toBe(false);
    } finally {
      restore();
    }
  });
});

describe('sessionStore.clearSession', () => {
  it('清除存储', () => {
    localStorage.setItem(SESSION_STORAGE_KEY, '{}');
    clearSession();
    expect(localStorage.getItem(SESSION_STORAGE_KEY)).toBeNull();
  });
});

describe('独立窗口的会话归属', () => {
  it('独立读写、按原值回收，不覆盖同名窗口后来写入的内容', () => {
    const label = 'tab-window-demo';
    const main = { ...emptySession(), tabs: [makeTab('a', '原始草稿', true)], activeTabId: 'a' };
    const other = { ...emptySession(), tabs: [makeTab('b', '移交稿', true)], activeTabId: 'b' };
    expect(saveSession(main)).toBe(true);
    expect(saveSession(other, label)).toBe(true);
    const previous = storedSnapshot(label)!;
    expect(savedWindowLabels()).toEqual([label]);
    other.tabs[0].file.content = '更新过的草稿';
    expect(saveSession(other, label)).toBe(true);
    clearSession(label, previous);
    expect(loadSession(label)).toEqual(other);
    expect(loadSession()).toEqual(main);
    clearSession(label, storedSnapshot(label)!);
    expect(savedWindowLabels()).toEqual([]);
    expect(loadSession()).toEqual(main);
  });
});
