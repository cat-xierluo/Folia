import { describe, expect, it } from 'vitest';
import {
  sessionReducer,
  sessionForWindowClose,
  bootstrapSession,
  bootstrapSessionForWindow,
  makeTabFromFile,
} from './sessionReducer';
import type { SessionState, Tab } from '../types/session';
import { MAX_TABS, MAX_RECENT_FILES } from '../types/session';
import { createEmptyFile } from '../types/document';
import { loadSession, saveSession } from '../services/sessionStore';

function file(name: string, content = '', dirty = false, path = `/tmp/${name}`) {
  return { ...createEmptyFile(), name, content, dirty, path };
}

function stateWith(tabs: SessionState['tabs'], activeTabId?: string): SessionState {
  return { tabs, activeTabId: activeTabId ?? tabs[0]?.id ?? '', recentFiles: [] };
}

describe('窗口关闭确认后的恢复内容', () => {
  it('待核实的原件不会在重启后开放编辑，手动恢复只生成一份无路径副本', () => {
    const backup = makeTabFromFile(file('移交.md', '完整正文', true));
    const loaded = { ...stateWith([]), transferBackups: [backup] };
    for (const label of ['main', 'tab-window-demo']) {
      const state = bootstrapSessionForWindow(loaded, label, [backup.id], false);
      expect(state.tabs).toHaveLength(1);
      expect(state.tabs[0].isPlaceholder).toBe(true);
      expect(sessionForWindowClose(state, new Map())?.transferBackups).toEqual([backup]);
      const action = { type: 'openTransferCopy' as const, backup, file: backup.file };
      const next = sessionReducer(state, action);
      expect(next.transferBackups).toEqual([]);
      expect(next.tabs).toHaveLength(1);
      expect(next.tabs[0].id).not.toBe(backup.id);
      expect(next.tabs[0].file).toMatchObject({
        path: '', resourceBasePath: backup.file.path, name: '移交 (2).md', dirty: true, content: '完整正文',
      });
      expect(sessionReducer(next, action)).toBe(next);
    }
  });

  it('两份同 ID 草稿冲突时保留两份，回收的副本不能自动覆盖原路径', () => {
    const original = makeTabFromFile(file('笔记.md', '主窗口修改', true));
    const incoming = { ...original, file: { ...original.file, content: '独立窗口修改' } };
    const action = {
      type: 'windowClosed' as const, remainingTabIds: [original.id], tabsById: { [original.id]: incoming },
    };
    const state = stateWith([original]);
    const next = sessionReducer(state, action);
    expect(next.tabs[0]).toBe(original);
    expect(next.tabs).toHaveLength(2);
    expect(next.tabs[1].id).not.toBe(original.id);
    expect(next.tabs[1].file).toMatchObject({ name: '笔记 (2).md', path: '', content: '独立窗口修改', dirty: true });
    expect(sessionReducer(state, { ...action, tabsById: { [original.id]: original } })).toBe(state);
  });

  it('未命名草稿和失效路径在放弃后移除，有原文件的只留重读标记', () => {
    const untitled = makeTabFromFile(file('草稿', '放弃', true, ''));
    const missing = { ...makeTabFromFile(file('失效.md', '放弃', true)), pathInvalid: true };
    const named = makeTabFromFile(file('有效.md', '也不恢复', true));
    const clean = makeTabFromFile(file('干净.md', '不变'));
    const state = stateWith([untitled, missing, named, clean]);
    const discarded = new Map(state.tabs.map((tab) => [tab.id, tab.file]));
    const next = sessionForWindowClose(state, discarded);
    expect(next?.activeTabId).toBe(named.id);
    expect(next?.tabs).toEqual([{
      ...named, draftPersisted: false,
      file: { ...named.file, content: '', lastSavedContent: '', dirty: false },
    }, clean]);
    expect(named.file.content).toBe('也不恢复');
  });

  it('确认过的文件在关闭前又产生改动时拒绝沿用旧选择', () => {
    const tab = makeTabFromFile(file('a.md', '新修改', true));
    const state = stateWith([tab]);
    expect(sessionForWindowClose(state, new Map())).toBeNull();
    expect(sessionForWindowClose(state, new Map([[tab.id, { ...tab.file, content: '旧修改' }]]))).toBeNull();
  });
});

describe('bootstrapSession', () => {
  it('有 tabs 时保留并修正失效的 activeTabId 到首个', () => {
    const tab = makeTabFromFile(file('a.md'));
    const loaded: SessionState = { tabs: [tab], activeTabId: '不存在', recentFiles: [] };
    expect(bootstrapSession(loaded)).toEqual({ tabs: [tab], activeTabId: tab.id, recentFiles: [] });
  });

  it('无 tabs 时给空占位标签，编辑器始终可用', () => {
    const result = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    expect(result.tabs).toHaveLength(1);
    expect(result.activeTabId).toBe(result.tabs[0].id);
    expect(result.tabs[0].file.name).toBe('未命名');
    expect(result.tabs[0].isPlaceholder).toBe(true);
  });
});

describe('bootstrapSessionForWindow', () => {
  it('#202：关闭启动恢复时只保留 dirty 与无路径非空草稿，最近文件和原会话不变', () => {
    const saved = makeTabFromFile(file('saved.md', 'saved'));
    const dirty = makeTabFromFile(file('dirty.md', 'draft', true));
    const deletedContent = makeTabFromFile(file('empty-draft.md', '', true));
    const untitled = makeTabFromFile({ ...createEmptyFile(), content: '未落盘内容' });
    const placeholder = makeTabFromFile(createEmptyFile(), true);
    const recentFiles = [{ path: saved.file.path, name: saved.file.name, openedAt: 123 }];
    const loaded: SessionState = { tabs: [saved, dirty, deletedContent, untitled, placeholder], activeTabId: saved.id, recentFiles };
    const snapshot = JSON.stringify(loaded);

    const result = bootstrapSessionForWindow(loaded, 'main', [], false);

    expect(result.tabs).toEqual([
      { ...dirty, autoSaveGuard: 'verify' },
      { ...deletedContent, autoSaveGuard: 'verify' },
      untitled,
    ]);
    expect(result.activeTabId).toBe(dirty.id);
    expect(result.recentFiles).toEqual(recentFiles);
    expect(JSON.stringify(loaded)).toBe(snapshot);
    expect(bootstrapSessionForWindow({ ...loaded, activeTabId: untitled.id }, 'main', [], false).activeTabId).toBe(untitled.id);
  });

  it('#202：关闭启动恢复且无草稿时回到最近文件首页', () => {
    const saved = makeTabFromFile(file('saved.md', 'saved'));
    const result = bootstrapSessionForWindow(stateWith([saved]), 'main', [], false);
    expect(result.tabs).toHaveLength(1);
    expect(result.tabs[0].isPlaceholder).toBe(true);
    expect(result.tabs[0].file.content).toBe('');
    expect(result.activeTabId).toBe(result.tabs[0].id);
  });

  it('冲突提示被忽略也不能放开自动保存，移交、回收和失败回滚后再次提示', () => {
    const tab = makeTabFromFile(file('原稿.md', '未保存', true));
    const initial = stateWith([tab]);
    const event = { type: 'setExternalChange' as const, id: tab.id, path: tab.file.path };
    const conflict = sessionReducer(initial, { ...event, status: 'conflict' });
    const dismissed = sessionReducer(conflict, { ...event, status: 'dismissed' });
    const hidden = dismissed.tabs[0];
    expect(hidden.autoSaveGuard).toBe('dismissed');
    const after = [
      bootstrapSessionForWindow(dismissed, 'main', []),
      bootstrapSessionForWindow(dismissed, 'tab-window-test', [tab.id]),
      sessionReducer(stateWith([]), { type: 'receiveTab', tab: hidden }),
      sessionReducer(stateWith([]), { type: 'restoreTransfer', tab: hidden, index: 0, active: true }),
      sessionReducer(stateWith([]), {
        type: 'windowClosed', remainingTabIds: [tab.id], tabsById: { [tab.id]: hidden },
      }),
    ];
    for (const state of after) expect(state.tabs).toEqual(conflict.tabs);
    expect(hidden.autoSaveGuard).toBe('dismissed');
  });

  it('旧路径通知、过期保存结果不能更改现有冲突，成功另存后解除保护', () => {
    const tab = makeTabFromFile(file('原稿.md', '修改', true));
    const { id } = tab;
    const notice = { type: 'setExternalChange' as const, id, path: tab.file.path, status: 'conflict' as const };
    const state = sessionReducer(stateWith([tab]), notice);
    const saved = { type: 'replaceFileIfUnchanged' as const, id, file: file('另存.md', '修改') };
    expect(sessionReducer(state, { ...saved, expected: { ...tab.file } })).toBe(state);
    const next = sessionReducer(state, { ...saved, expected: tab.file });
    expect(next.tabs[0].autoSaveGuard).toBeUndefined();
    expect(sessionReducer(next, notice)).toBe(next);
  });

  it.each(['conflict', 'dismissed'] as const)('同 ID 回收时把 %s 带给旧标签，关闭重开偏好也保留干净冲突', (autoSaveGuard) => {
    const original = makeTabFromFile(file('冲突.md', '相同内容', true));
    const cached = { ...original, autoSaveGuard };
    const recovered = sessionReducer(stateWith([original]), {
      type: 'windowClosed', remainingTabIds: [original.id], tabsById: { [original.id]: cached },
    });
    expect(recovered.tabs).toEqual([{ ...original, autoSaveGuard: 'conflict' }]);
    expect(original.autoSaveGuard).toBeUndefined();
    const clean = { ...cached, file: { ...cached.file, dirty: false } };
    expect(bootstrapSessionForWindow(stateWith([clean]), 'main', [], false).tabs)
      .toEqual([{ ...clean, autoSaveGuard: 'conflict' }]);
  });

  it('干净文本标签在移交间隙也可能错过修改，首次写盘需要核对', () => {
    const tab = makeTabFromFile(file('干净.md', '移交前'));
    const empty = stateWith([]);
    const results = [
      bootstrapSessionForWindow(stateWith([tab])),
      bootstrapSessionForWindow(stateWith([tab]), 'tab-window-detached', [tab.id]),
      sessionReducer(empty, { type: 'receiveTab', tab }),
      sessionReducer(empty, { type: 'restoreTransfer', tab, index: 0, active: true }),
      sessionReducer(empty, { type: 'windowClosed', remainingTabIds: [tab.id], tabsById: { [tab.id]: tab } }),
    ];
    for (const result of results) expect(result.tabs).toEqual([{ ...tab, autoSaveGuard: 'verify' }]);
    expect(tab.autoSaveGuard).toBeUndefined();
  });

  it('接收冲突后，其他同路径标签首次自动保存也要核对，不影响无关标签', () => {
    const original = makeTabFromFile(file('同名.md', '目标窗口的编辑', true));
    const unrelated = makeTabFromFile(file('其他.md', '另一个文件', true));
    const incoming = { ...makeTabFromFile(file('同名.md', '来自另一窗口', true)), autoSaveGuard: 'conflict' as const };
    const state = stateWith([original, unrelated]);
    for (const result of [
      sessionReducer(state, { type: 'receiveTab', tab: incoming }),
      sessionReducer(state, { type: 'windowClosed', remainingTabIds: [incoming.id], tabsById: { [incoming.id]: incoming } }),
    ]) {
      expect(result.tabs).toEqual([{ ...original, autoSaveGuard: 'verify' }, unrelated, incoming]);
    }
  });

  it('#202：关闭启动恢复不影响运行中的独立窗口显式接收已保存标签', () => {
    const main = makeTabFromFile(file('main.md', 'main'));
    const detached = makeTabFromFile(file('detached.md', 'detached'));
    const result = bootstrapSessionForWindow(stateWith([main, detached]), 'tab-window-202', [detached.id], false);
    expect(result.tabs).toEqual([{ ...detached, autoSaveGuard: 'verify' }]);
    expect(result.activeTabId).toBe(detached.id);
    expect(bootstrapSessionForWindow(stateWith([main, detached]), 'tab-window-202', [], false).tabs[0].isPlaceholder).toBe(true);
  });

  it('tab-window 启动时只恢复 URL 指定的 tab，避免独立窗口加载整套 session', () => {
    const t1 = makeTabFromFile(file('main.md', 'main'));
    const t2 = makeTabFromFile(file('detached.md', 'detached'));
    const loaded: SessionState = { tabs: [t1, t2], activeTabId: t1.id, recentFiles: [] };

    const result = bootstrapSessionForWindow(loaded, 'tab-window-abc', [t2.id]);

    expect(result.tabs).toEqual([{ ...t2, autoSaveGuard: 'verify' }]);
    expect(result.activeTabId).toBe(t2.id);
  });

  it('main 窗口仍按完整 session 恢复', () => {
    const t1 = makeTabFromFile(file('main.md', 'main'));
    const t2 = makeTabFromFile(file('detached.md', 'detached'));
    const loaded: SessionState = { tabs: [t1, t2], activeTabId: t2.id, recentFiles: [] };

    const result = bootstrapSessionForWindow(loaded, 'main', [t1.id]);

    expect(result.tabs).toEqual([t1, t2].map((tab) => ({ ...tab, autoSaveGuard: 'verify' })));
    expect(result.activeTabId).toBe(t2.id);
  });

  // ISS-170 review follow-up：tab-window 缺 tabIds 时必须用占位 tab，不泄漏主 session。
  it('tab-window 缺 tabIds 时返回占位 tab，不展示主窗口整套 session', () => {
    const t1 = makeTabFromFile(file('main.md', 'main'));
    const t2 = makeTabFromFile(file('detached.md', 'detached'));
    const loaded: SessionState = { tabs: [t1, t2], activeTabId: t1.id, recentFiles: [] };

    const result = bootstrapSessionForWindow(loaded, 'tab-window-abc', []);

    expect(result.tabs).toHaveLength(1);
    expect(result.tabs[0].isPlaceholder).toBe(true);
    expect(result.activeTabId).toBe(result.tabs[0].id);
    // 不应包含主 session 的任何 tab
    expect(result.tabs).not.toContain(t1);
    expect(result.tabs).not.toContain(t2);
  });

  it('tab-window 的 tabIds 与主 session 全部失配时返回占位 tab', () => {
    const t1 = makeTabFromFile(file('main.md', 'main'));
    const loaded: SessionState = { tabs: [t1], activeTabId: t1.id, recentFiles: [] };

    const result = bootstrapSessionForWindow(loaded, 'tab-window-abc', ['不存在的-id']);

    expect(result.tabs).toHaveLength(1);
    expect(result.tabs[0].isPlaceholder).toBe(true);
    expect(result.tabs).not.toContain(t1);
  });
});

describe('sessionReducer.openInNewTab', () => {
  it('active 非占位时增加标签并激活', () => {
    const t1 = makeTabFromFile(file('exist.md', 'E'));
    const start = stateWith([t1], t1.id);
    const next = sessionReducer(start, { type: 'openInNewTab', file: file('a.md', 'A') });
    expect(next.tabs).toHaveLength(2);
    expect(next.activeTabId).toBe(next.tabs[1].id);
    expect(next.tabs[1].file.content).toBe('A');
  });

  it('active 为占位标签时替换之（不累积「未命名」空标签）', () => {
    const start = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    expect(start.tabs).toHaveLength(1);
    expect(start.tabs[0].isPlaceholder).toBe(true);
    const next = sessionReducer(start, { type: 'openInNewTab', file: file('a.md', 'A') });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].file.name).toBe('a.md');
    expect(next.tabs[0].isPlaceholder).toBe(false);
  });

  it('openInNewTab 创建的标签非占位（isPlaceholder=false）', () => {
    const start = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    const next = sessionReducer(start, { type: 'openInNewTab', file: file('a.md', 'A') });
    expect(next.tabs[next.tabs.length - 1].isPlaceholder).toBe(false);
  });

  it('超 MAX_TABS 时 LRU 关闭最旧非 dirty 非激活标签', () => {
    let s = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    for (let i = 0; i < MAX_TABS; i++) {
      s = sessionReducer(s, { type: 'openInNewTab', file: file(`f${i}.md`, `c${i}`) });
    }
    expect(s.tabs).toHaveLength(MAX_TABS);
    expect(s.activeTabId).toBe(s.tabs[s.tabs.length - 1].id);
  });

  it('LRU 精确关闭最旧非 dirty 标签，保留所有 dirty 与新标签', () => {
    const dirty = makeTabFromFile(file('dirty.md', 'x', true));
    const tabs: Tab[] = [dirty];
    for (let i = 1; i < MAX_TABS; i++) tabs.push(makeTabFromFile(file(`c${i}.md`)));
    const start: SessionState = { tabs, activeTabId: tabs[MAX_TABS - 1].id, recentFiles: [] };
    const next = sessionReducer(start, { type: 'openInNewTab', file: file('new.md', 'n') });
    expect(next.tabs).toHaveLength(MAX_TABS);
    expect(next.tabs.some((t) => t.file.name === 'dirty.md')).toBe(true);
    expect(next.tabs.some((t) => t.file.name === 'c1.md')).toBe(false);
    expect(next.tabs[next.tabs.length - 1].file.name).toBe('new.md');
    expect(next.activeTabId).toBe(next.tabs[next.tabs.length - 1].id);
  });
});

describe('sessionReducer.newBlankTab', () => {
  it('新增一个占位标签（isPlaceholder=true）并激活，不替换当前标签', () => {
    const start = stateWith([makeTabFromFile(file('a.md', 'A'))]);
    const next = sessionReducer(start, { type: 'newBlankTab' });
    expect(next.tabs).toHaveLength(2);
    expect(next.tabs[1].isPlaceholder).toBe(true);
    expect(next.activeTabId).toBe(next.tabs[1].id);
    // 原标签原样保留，未被消费
    expect(next.tabs[0].file.name).toBe('a.md');
    expect(next.tabs[0].isPlaceholder).toBe(false);
  });

  it('当前 active 为占位标签时也新增而非替换（保留欢迎页可达性，ISS-88）', () => {
    const placeholder = makeTabFromFile(createEmptyFile(), true);
    const start = stateWith([placeholder]);
    expect(start.tabs[0].isPlaceholder).toBe(true);
    const next = sessionReducer(start, { type: 'newBlankTab' });
    expect(next.tabs).toHaveLength(2);
    // 关键：原占位标签保留，不会被消费成空白编辑器
    expect(next.tabs[0].isPlaceholder).toBe(true);
    expect(next.tabs[1].isPlaceholder).toBe(true);
    expect(next.activeTabId).toBe(next.tabs[1].id);
  });

  it('超 MAX_TABS 时 LRU 关闭最旧非 dirty 标签，保留新占位', () => {
    let s: SessionState = { tabs: [], activeTabId: '', recentFiles: [] };
    for (let i = 0; i < MAX_TABS; i++) {
      s = sessionReducer(s, { type: 'openInNewTab', file: file(`f${i}.md`, `c${i}`) });
    }
    const next = sessionReducer(s, { type: 'newBlankTab' });
    expect(next.tabs).toHaveLength(MAX_TABS);
    expect(next.tabs[next.tabs.length - 1].isPlaceholder).toBe(true);
    expect(next.activeTabId).toBe(next.tabs[next.tabs.length - 1].id);
  });
});

describe('sessionReducer.switchTab', () => {
  it('切换激活标签', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const t2 = makeTabFromFile(file('b.md'));
    const start = stateWith([t1, t2], t2.id);
    expect(sessionReducer(start, { type: 'switchTab', id: t1.id }).activeTabId).toBe(t1.id);
  });

  it('id 不存在时返回同一引用（不变）', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const start = stateWith([t1]);
    expect(sessionReducer(start, { type: 'switchTab', id: '不存在' })).toBe(start);
  });
});

describe('sessionReducer.closeTab', () => {
  it('关闭最后一个标签时补空占位', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const start = stateWith([t1], t1.id);
    const next = sessionReducer(start, { type: 'closeTab', id: t1.id, confirmed: true });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].file.name).toBe('未命名');
    expect(next.tabs[0].isPlaceholder).toBe(true);
  });

  it('dirty 标签未确认时返回同一引用（取消）', () => {
    const t1 = makeTabFromFile(file('a.md', 'A', true));
    const start = stateWith([t1], t1.id);
    expect(sessionReducer(start, { type: 'closeTab', id: t1.id, confirmed: false })).toBe(start);
  });

  it('dirty 标签确认后关闭，active 切到剩余末尾', () => {
    const t1 = makeTabFromFile(file('a.md', 'A', true));
    const t2 = makeTabFromFile(file('b.md'));
    const start = stateWith([t1, t2], t1.id);
    const next = sessionReducer(start, { type: 'closeTab', id: t1.id, confirmed: true });
    expect(next.tabs).toHaveLength(1);
    expect(next.activeTabId).toBe(t2.id);
  });
});

describe('sessionReducer 批量关闭（closeOthers/closeToRight/closeAll）', () => {
  it.each(['conflict', 'dismissed'] as const)('超过标签上限或批量关闭时保留干净的 %s 标签', (autoSaveGuard) => {
    const protectedTab = { ...makeTabFromFile(file('需要裁决.md', '保留')), autoSaveGuard };
    const other = makeTabFromFile(file('另一个.md'));
    const rest = Array.from({ length: MAX_TABS - 2 }, (_, i) => makeTabFromFile(file(`其他${i}.md`)));
    const full = stateWith([protectedTab, other, ...rest]);
    const both = stateWith([other, protectedTab]);
    for (const next of [
      sessionReducer(full, { type: 'openInNewTab', file: file('新打开.md') }),
      sessionReducer(full, { type: 'newBlankTab' }),
      sessionReducer(both, { type: 'closeOthers', id: other.id }),
      sessionReducer(both, { type: 'closeToRight', id: other.id }),
      sessionReducer(both, { type: 'closeAll' }),
    ]) {
      expect(next.tabs).toContain(protectedTab);
      expect(next.tabs.length).toBeLessThanOrEqual(MAX_TABS);
    }
  });

  it('closeOthers 保留目标与 dirty，关其他非 dirty', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const t2 = makeTabFromFile(file('b.md', 'B', true));
    const t3 = makeTabFromFile(file('c.md'));
    const start = stateWith([t1, t2, t3], t3.id);
    const next = sessionReducer(start, { type: 'closeOthers', id: t3.id });
    expect(next.tabs.map((t) => t.file.name)).toEqual(['b.md', 'c.md']);
    expect(next.activeTabId).toBe(t3.id);
  });

  it('closeToRight 关目标右侧非 dirty，保留目标/左侧/dirty', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const t2 = makeTabFromFile(file('b.md'));
    const t3 = makeTabFromFile(file('c.md', 'C', true));
    const t4 = makeTabFromFile(file('d.md'));
    const start = stateWith([t1, t2, t3, t4], t2.id);
    const next = sessionReducer(start, { type: 'closeToRight', id: t2.id });
    expect(next.tabs.map((t) => t.file.name)).toEqual(['a.md', 'b.md', 'c.md']);
    expect(next.activeTabId).toBe(t2.id);
  });

  it('closeAll 全非 dirty 时补占位', () => {
    const start = stateWith([makeTabFromFile(file('a.md')), makeTabFromFile(file('b.md'))], '');
    const next = sessionReducer(start, { type: 'closeAll' });
    expect(next.tabs).toHaveLength(1);
    expect(next.tabs[0].isPlaceholder).toBe(true);
  });

  it('closeAll 有 dirty 时保留 dirty', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const t2 = makeTabFromFile(file('b.md', 'B', true));
    const start = stateWith([t1, t2], t1.id);
    const next = sessionReducer(start, { type: 'closeAll' });
    expect(next.tabs.map((t) => t.file.name)).toEqual(['b.md']);
  });

  it('closeOthers 目标不存在时不变（I-1 守卫）', () => {
    const start = stateWith([makeTabFromFile(file('a.md')), makeTabFromFile(file('b.md'))], '');
    expect(sessionReducer(start, { type: 'closeOthers', id: '不存在' })).toBe(start);
  });

  it('closeAll 全 dirty 时保留原 active（I-2）', () => {
    const t1 = makeTabFromFile(file('a.md', 'A', true));
    const t2 = makeTabFromFile(file('b.md', 'B', true));
    const start = stateWith([t1, t2], t2.id);
    const next = sessionReducer(start, { type: 'closeAll' });
    expect(next.activeTabId).toBe(t2.id);
  });
});

describe('sessionReducer.updateActiveFile', () => {
  it('修改当前标签内容', () => {
    const t1 = makeTabFromFile(file('a.md', 'A'));
    const start = stateWith([t1], t1.id);
    const next = sessionReducer(start, { type: 'updateActiveFile', updater: (f) => ({ ...f, content: 'A2', dirty: true }) });
    expect(next.tabs[0].file.content).toBe('A2');
    expect(next.tabs[0].file.dirty).toBe(true);
  });

  it('不影响非激活标签', () => {
    const t1 = makeTabFromFile(file('a.md', 'A'));
    const t2 = makeTabFromFile(file('b.md', 'B'));
    const start = stateWith([t1, t2], t1.id);
    const next = sessionReducer(start, { type: 'updateActiveFile', updater: (f) => ({ ...f, content: 'X' }) });
    expect(next.tabs[1].file.content).toBe('B');
  });
});

describe('sessionReducer.recordRecentFile', () => {
  it('记录并按 path 去重', () => {
    const start = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    const a = sessionReducer(start, { type: 'recordRecentFile', file: file('a.md') });
    const a2 = sessionReducer(a, { type: 'recordRecentFile', file: file('a.md') });
    expect(a2.recentFiles).toHaveLength(1);
  });

  it('无 path 不记录', () => {
    const start = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    const next = sessionReducer(start, { type: 'recordRecentFile', file: { ...createEmptyFile(), name: 'x' } });
    expect(next.recentFiles).toHaveLength(0);
  });

  it('超过上限时截断到 MAX_RECENT_FILES（最新的优先保留）', () => {
    // ISS-183 覆盖空白：验证 reducer 的 .slice(0, MAX_RECENT_FILES) 截断。
    // 虽然组件层已加折叠，但存储上限本身仍需有测试守住，避免回归。
    let state = bootstrapSession({ tabs: [], activeTabId: '', recentFiles: [] });
    // 连续记录 MAX_RECENT_FILES + 1 个不同文件
    for (let i = 0; i < MAX_RECENT_FILES + 1; i++) {
      state = sessionReducer(state, { type: 'recordRecentFile', file: file(`doc-${i}.md`) });
    }
    expect(state.recentFiles).toHaveLength(MAX_RECENT_FILES);
    // 最新记录的文件应排在最前（recordRecentFile 把新条目 unshift 到头部）
    expect(state.recentFiles[0].name).toBe(`doc-${MAX_RECENT_FILES}.md`);
    // 最早记录的文件应已被挤出（doc-0 不在列表）
    expect(state.recentFiles.some((r) => r.name === 'doc-0.md')).toBe(false);
  });
});

describe('sessionReducer.removeRecentFile / clearRecentFiles', () => {
  const recent = (path: string): { path: string; name: string; openedAt: number } => ({ path, name: path.split('/').pop() ?? path, openedAt: 1 });
  const startWith = (recentFiles: { path: string; name: string; openedAt: number }[]): SessionState => ({
    tabs: [makeTabFromFile(file('a.md'))],
    activeTabId: '',
    recentFiles,
  });

  it('removeRecentFile 按 path 移除单条', () => {
    const start = startWith([recent('/tmp/a.md'), recent('/tmp/b.md')]);
    const next = sessionReducer(start, { type: 'removeRecentFile', path: '/tmp/a.md' });
    expect(next.recentFiles).toHaveLength(1);
    expect(next.recentFiles[0].path).toBe('/tmp/b.md');
  });

  it('removeRecentFile path 不存在时列表不变', () => {
    const start = startWith([recent('/tmp/a.md')]);
    const next = sessionReducer(start, { type: 'removeRecentFile', path: '/tmp/不存在.md' });
    expect(next.recentFiles).toHaveLength(1);
  });

  it('clearRecentFiles 清空全部', () => {
    const start = startWith([recent('/tmp/a.md'), recent('/tmp/b.md')]);
    const next = sessionReducer(start, { type: 'clearRecentFiles' });
    expect(next.recentFiles).toHaveLength(0);
  });

  it('删除 / 清空不影响 tabs', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const start: SessionState = { tabs: [t1], activeTabId: t1.id, recentFiles: [recent('/tmp/a.md')] };
    const cleared = sessionReducer(start, { type: 'clearRecentFiles' });
    expect(cleared.tabs).toBe(start.tabs);
    expect(cleared.activeTabId).toBe(t1.id);
  });
});

describe('sessionReducer.markPathInvalid', () => {
  it('标记指定 tab 为 pathInvalid', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const start = stateWith([t1], t1.id);
    const next = sessionReducer(start, { type: 'markPathInvalid', id: t1.id });
    expect(next.tabs[0].pathInvalid).toBe(true);
  });

  it('id 不存在时不变', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const start = stateWith([t1]);
    expect(sessionReducer(start, { type: 'markPathInvalid', id: '不存在' })).toBe(start);
  });

  it('不影响其他标签', () => {
    const t1 = makeTabFromFile(file('a.md'));
    const t2 = makeTabFromFile(file('b.md'));
    const start = stateWith([t1, t2], t1.id);
    const next = sessionReducer(start, { type: 'markPathInvalid', id: t1.id });
    expect(next.tabs[0].pathInvalid).toBe(true);
    expect(next.tabs[1].pathInvalid).toBeUndefined();
  });
});

describe('#179 asynchronous completion binding', () => {
  it('updates the originating background tab while retaining the active document', () => {
    const a = makeTabFromFile(file('a.md', '# A draft', true));
    const b = makeTabFromFile(file('b.md', '# B'));
    const initial = stateWith([a, b], b.id);
    const saved = { ...a.file, dirty: false };
    const next = sessionReducer(initial, { type: 'replaceFileIfUnchanged', id: a.id, expected: a.file, file: saved });
    expect(next.activeTabId).toBe(b.id);
    expect(next.tabs[1]).toBe(b);
    expect(next.tabs[0].file).toBe(saved);
  });

  it('does not discard edits made after the IO snapshot or resurrect closed tabs', () => {
    const a = makeTabFromFile(file('a.md', '# A draft', true));
    const newer = { ...a, file: { ...a.file, content: '# Newer unsaved draft' } };
    const initial = stateWith([newer]);
    const action = { type: 'replaceFileIfUnchanged' as const, id: a.id, expected: a.file, file: { ...a.file, dirty: false } };
    expect(sessionReducer(initial, action)).toBe(initial);
    const reopened = makeTabFromFile(a.file);
    const afterClose = stateWith([reopened]);
    expect(sessionReducer(afterClose, action)).toBe(afterClose);
  });
});

// 同一事件批次内 switch 已入队而 ref/effect 尚未刷新，reducer 仍须拒绝旧编辑器回调。
it('#179: queued switch followed by old editor input cannot mutate the new active tab', () => {
  const a = makeTabFromFile(file('a.md', '# A'));
  const b = makeTabFromFile(file('b.md', '# B'));
  const switched = sessionReducer(stateWith([a, b]), { type: 'switchTab', id: b.id });
  const afterOldInput = sessionReducer(switched, { type: 'updateFile', id: a.id, updater: (prev) => ({ ...prev, content: '# Late A' }) });
  expect(afterOldInput).toBe(switched);
  const edited = sessionReducer(switched, { type: 'updateFile', id: b.id, updater: (prev) => ({ ...prev, content: '# B edit' }) });
  expect(edited.tabs[1].file.content).toBe('# B edit');
  expect(edited.tabs[0]).toBe(a);
});

describe('降级草稿重读与另存恢复', () => {
  it('空文档也是有效读盘结果，解除降级和失效标志', () => {
    const tab = { ...makeTabFromFile(file('空白.md')), draftPersisted: false, pathInvalid: true };
    const result = sessionReducer(stateWith([tab]), {
      type: 'replaceFileIfUnchanged', id: tab.id, expected: tab.file, file: { ...tab.file },
    });
    expect(result.tabs[0].draftPersisted).toBe(true);
    expect(result.tabs[0].pathInvalid).toBeFalsy();
  });

  it('重复的失效通知不产生新状态', () => {
    const tab = { ...makeTabFromFile(file('失效.md')), pathInvalid: true };
    const state = stateWith([tab]);
    expect(sessionReducer(state, { type: 'markPathInvalid', id: tab.id })).toBe(state);
  });
});

describe('#22 新草稿的来源标签', () => {
  const openDraft = (state: SessionState) => sessionReducer(state, { type: 'newDraft' });
  const close = (state: SessionState, id = state.activeTabId, confirmed = true) => sessionReducer(state, { type: 'closeTab', id, confirmed });

  it('直接新建并放弃时回到发起标签，嵌套空草稿逐层返回', () => {
    const a = makeTabFromFile(file('a.md'));
    const other = makeTabFromFile(file('other.md'));
    const first = openDraft(stateWith([a, other], a.id));
    const firstId = first.activeTabId;
    const second = openDraft(first);
    expect(close(second).activeTabId).toBe(firstId);
    expect(close(close(second)).activeTabId).toBe(a.id);
  });

  it('+ 欢迎页新建继承发起标签；欢迎页自身关闭也返回来源', () => {
    const a = makeTabFromFile(file('a.md'));
    const other = makeTabFromFile(file('other.md'));
    const welcome = sessionReducer(stateWith([a, other], a.id), { type: 'newBlankTab' });
    expect(close(welcome).activeTabId).toBe(a.id);
    const draft = openDraft(welcome);
    expect(draft.tabs.some((t) => t.id === welcome.activeTabId)).toBe(false);
    expect(close(draft).activeTabId).toBe(a.id);
  });

  it('来源欢迎页被替换时不留下失效或指向自身的来源', () => {
    const initial = bootstrapSession(stateWith([]));
    const draft = openDraft(initial);
    expect(draft.tabs).toHaveLength(1);
    expect(close(draft).tabs[0].isPlaceholder).toBe(true);
  });

  it('来源先关闭时回退末尾；关闭非活动草稿不改变焦点', () => {
    const a = makeTabFromFile(file('a.md'));
    const b = makeTabFromFile(file('b.md'));
    const draft = openDraft(stateWith([a, b], a.id));
    const draftId = draft.activeTabId;
    const removedOrigin = close(draft, a.id);
    expect(close(removedOrigin).activeTabId).toBe(b.id);
    const switched = sessionReducer(draft, { type: 'switchTab', id: b.id });
    expect(close(switched, draftId).activeTabId).toBe(b.id);
  });

  it('首次保存后关闭遵循普通标签语义，异步及同步更新均如此', () => {
    const a = makeTabFromFile(file('a.md'));
    const b = makeTabFromFile(file('b.md'));
    const draft = openDraft(stateWith([a, b], a.id));
    const tab = draft.tabs.find((t) => t.id === draft.activeTabId)!;
    const saved = file('saved.md');
    const variants = [
      sessionReducer(draft, { type: 'replaceFileIfUnchanged', id: tab.id, expected: tab.file, file: saved }),
      sessionReducer(draft, { type: 'updateFile', id: tab.id, updater: () => saved }),
      sessionReducer(draft, { type: 'updateActiveFile', updater: () => saved }),
    ];
    for (const state of variants) {
      expect(state.tabs.find((t) => t.id === tab.id)?.originTabId).toBeUndefined();
      expect(close(state).activeTabId).toBe(b.id);
      const unpathed = sessionReducer(state, { type: 'updateActiveFile', updater: (f) => ({ ...f, path: '' }) });
      expect(close(unpathed).activeTabId).toBe(b.id);
    }
  });

  it('普通有路径文档关闭仍回退末尾，未确认的 dirty 草稿不关闭', () => {
    const a = makeTabFromFile(file('a.md'));
    const b = makeTabFromFile(file('b.md'));
    const opened = sessionReducer(stateWith([a, b], a.id), { type: 'openInNewTab', file: file('c.md') });
    expect(close(opened).activeTabId).toBe(b.id);
    const draft = openDraft(stateWith([a, b], a.id));
    const dirty = sessionReducer(draft, { type: 'updateActiveFile', updater: (f) => ({ ...f, dirty: true, content: '草稿' }) });
    expect(close(dirty, dirty.activeTabId, false)).toBe(dirty);
    expect(close(dirty).activeTabId).toBe(a.id);
  });

  it.each(['direct', 'welcome'] as const)('达到上限时 %s 优先保留发起标签及 dirty、冲突标签', (method) => {
    const origin = makeTabFromFile(file('origin.md'));
    const dirty = makeTabFromFile(file('dirty.md', 'draft', true));
    const conflict = { ...makeTabFromFile(file('conflict.md')), autoSaveGuard: 'conflict' as const };
    const rest = Array.from({ length: MAX_TABS - 3 }, (_, i) => makeTabFromFile(file(`rest${i}.md`)));
    const start = stateWith([origin, dirty, conflict, ...rest], origin.id);
    const next = method === 'direct' ? openDraft(start) : sessionReducer(start, { type: 'newBlankTab' });
    expect(next.tabs).toHaveLength(MAX_TABS);
    expect(next.tabs).toContain(origin);
    expect(next.tabs).toContain(dirty);
    expect(next.tabs).toContain(conflict);
    const draft = method === 'welcome' ? openDraft(next) : next;
    expect(close(draft).activeTabId).toBe(origin.id);
  });

  it('除来源外没有可淘汰标签时可回退淘汰来源，保护 dirty 和冲突', () => {
    const origin = makeTabFromFile(file('origin.md'));
    const rest = Array.from({ length: MAX_TABS - 1 }, (_, i) => makeTabFromFile(file(`dirty${i}.md`, 'x', true)));
    const next = openDraft(stateWith([origin, ...rest], origin.id));
    expect(next.tabs).toHaveLength(MAX_TABS);
    expect(next.tabs).not.toContain(origin);
    for (const tab of rest) expect(next.tabs).toContain(tab);
  });
});

it('#22 转移移除不是主动关闭草稿，保持原有焦点回退语义', () => {
  const origin = makeTabFromFile(file('origin.md'));
  const other = makeTabFromFile(file('other.md'));
  const draft = sessionReducer(stateWith([origin, other], origin.id), { type: 'newDraft' });
  const result = sessionReducer(draft, { type: 'removeTabById', id: draft.activeTabId });
  expect(result.activeTabId).toBe(other.id);
});

it('#22 会话持久化后仍能返回来源标签', () => {
  const origin = makeTabFromFile(file('origin.md'));
  const other = makeTabFromFile(file('other.md'));
  const draft = sessionReducer(stateWith([origin, other], origin.id), { type: 'newDraft' });
  expect(saveSession(draft)).toBe(true);
  const restored = loadSession();
  expect(sessionReducer(restored, { type: 'closeTab', id: restored.activeTabId, confirmed: true }).activeTabId).toBe(origin.id);
});
