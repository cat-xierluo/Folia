import type { SessionState, PersistedSession, Tab } from '../types/session';
import { DRAFT_PERSIST_MAX_BYTES } from '../types/session';

export const SESSION_STORAGE_KEY = 'folia.session.v1';
const WINDOW_PREFIX = SESSION_STORAGE_KEY + '.window.';

function sessionKey(label: string): string {
  return label === 'main' ? SESSION_STORAGE_KEY : WINDOW_PREFIX + label;
}

export function savedWindowLabels(): string[] {
  const labels: string[] = [];
  try {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(WINDOW_PREFIX + 'tab-window-')) labels.push(key.slice(WINDOW_PREFIX.length));
    }
  } catch {
    // 存储不可用时不尝试回收。
  }
  return labels;
}

/** 回收前后核对原串，避免误删已复用该 label 的另一窗口快照。 */
export function storedSnapshot(label: string): string | null {
  try {
    return localStorage.getItem(sessionKey(label));
  } catch {
    return null;
  }
}

/** 沿用 ISS-198 的会话 JSON 长度预算，以 UTF-16 码元计。实际 localStorage 配额另由写入结果判定。 */
export const SESSION_PERSIST_MAX_BYTES = 2 * 1024 * 1024;

function emptySession(): SessionState {
  return { tabs: [], activeTabId: '', recentFiles: [] };
}

function isPersistedSession(value: unknown): value is PersistedSession {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  return (
    v.version === 1 &&
    Array.isArray(v.tabs) &&
    typeof v.activeTabId === 'string' &&
    Array.isArray(v.recentFiles)
  );
}

/** 读取持久化会话；无存储 / 损坏 / 版本不匹配时返回空会话，绝不抛异常。 */
export function loadSession(label = 'main'): SessionState {
  try {
    const raw = storedSnapshot(label);
    if (!raw) return emptySession();
    const parsed: unknown = JSON.parse(raw);
    if (!isPersistedSession(parsed)) return emptySession();
    return {
      // 单个损坏条目不能拖累其余有效草稿。旧版本可能没有保存基线。
      tabs: parsed.tabs.filter((tab) => typeof tab?.id === 'string' && typeof tab.file?.path === 'string'
        && typeof tab.file.name === 'string' && typeof tab.file.content === 'string').map((tab) => {
        if (typeof tab.file.lastSavedContent !== 'string') {
          tab.file.lastSavedContent = tab.file.dirty ? '' : tab.file.content;
        }
        // 旧版会话剥离了 DOCX 预览，却仍把它标成可直接恢复。重启时也允许失效路径重试一次。
        const needsDocx = tab.file.fileType === 'docx' && tab.file.docxHtml === undefined;
        const restored = { ...tab, isPlaceholder: tab.isPlaceholder ?? false };
        if (needsDocx) restored.draftPersisted = false;
        if (!restored.draftPersisted && !tab.file.content && tab.file.path) delete restored.pathInvalid;
        return restored;
      }),
      activeTabId: parsed.activeTabId,
      recentFiles: parsed.recentFiles.filter((item) => typeof item?.path === 'string' && typeof item.name === 'string'),
    };
  } catch {
    return emptySession();
  }
}

/** 剥离 docxHtml 的文件浅拷贝（rest 解构会产生未使用变量，eslint 无 `_` 前缀豁免）。 */
function omitDocxHtml(file: Tab['file']): Tab['file'] {
  const clone: Tab['file'] = { ...file };
  delete clone.docxHtml;
  return clone;
}

// 只有干净且路径有效的标签可以从磁盘重建。无路径的旧草稿未必标过 dirty。
function canReload(tab: Tab): boolean {
  return Boolean(tab.file.path) && !tab.pathInvalid && !tab.file.dirty;
}

function degradeTab(tab: Tab): Tab {
  return { ...tab, draftPersisted: false, file: { ...tab.file, content: '', lastSavedContent: '' } };
}

function textSize(tab: Tab): number {
  return tab.file.content.length + tab.file.lastSavedContent.length;
}

function serializeSession(session: SessionState, transferReceipt?: string): string | null {
  const tabs = session.tabs.map((tab) => {
    const copy = { ...tab, file: omitDocxHtml(tab.file) };
    if (tab.file.fileType === 'docx' && tab.file.path) return degradeTab(copy);
    if (canReload(tab) && tab.file.content.length > DRAFT_PERSIST_MAX_BYTES) return degradeTab(copy);
    return copy;
  });

  // 超大未保存正文已必然超限，避免每次停顿都在主线程构造多 MB 的无用 JSON。
  if (tabs.reduce((sum, tab) => sum + (canReload(tab) ? 0 : textSize(tab)), 0) > SESSION_PERSIST_MAX_BYTES) {
    return null;
  }
  const persisted: PersistedSession = {
    version: 1,
    activeTabId: session.activeTabId,
    recentFiles: session.recentFiles,
    tabs,
    transferReceipt,
  };
  const raw = JSON.stringify(persisted);
  if (raw.length <= SESSION_PERSIST_MAX_BYTES) return raw;

  // 每次只计算被降级标签的实际 JSON 长度差（包括转义字符），避免逐轮序列化整份会话。
  const candidates = tabs
    .map((tab, index) => ({ tab, index }))
    .filter(({ tab }) => canReload(tab) && textSize(tab) > 0)
    .sort((a, b) => textSize(b.tab) - textSize(a.tab));
  let length = raw.length;
  for (const { tab, index } of candidates) {
    tabs[index] = degradeTab(tab);
    length -= JSON.stringify(tab).length - JSON.stringify(tabs[index]).length;
    if (length <= SESSION_PERSIST_MAX_BYTES) return JSON.stringify(persisted);
  }
  return null;
}

// 总预算不足时，大草稿沿用相同标签、相同文件的上次备份，其他标签仍可更新。
// 没有旧副本就跳过该大草稿，绝不能用空白文件冒充已备份。调用方始终收到失败。
function partialSnapshot(session: SessionState, previous: SessionState): string | null {
  if (session.tabs.length < 2) return null;
  const backups = new Map(previous.tabs.map((tab) => [tab.id, tab]));
  const candidates = session.tabs.filter((tab) => !canReload(tab) && textSize(tab) > 0)
    .sort((a, b) => textSize(b) - textSize(a));
  let tabs = session.tabs;
  for (const tab of candidates) {
    const old = backups.get(tab.id);
    if (old && old.file.path === tab.file.path) {
      if (textSize(old) >= textSize(tab)) continue;
      tabs = tabs.map((t) => t === tab ? old : t);
    } else {
      tabs = tabs.filter((t) => t !== tab);
    }
    if (!tabs.length) return null;
    const activeTabId = tabs.some((t) => t.id === session.activeTabId) ? session.activeTabId : tabs[0].id;
    const raw = serializeSession({ ...session, tabs, activeTabId });
    if (raw !== null) return raw;
  }
  return null;
}

/** 仅在全部标签可恢复时返回 true。移交期间禁止部分写入覆盖唯一备份。 */
export function saveSession(session: SessionState, label = 'main', options: {
  requireComplete?: boolean;
  transferReceipt?: string;
} = {}): boolean {
  try {
    const raw = serializeSession(session, options.transferReceipt);
    if (raw !== null) {
      try {
        localStorage.setItem(sessionKey(label), raw);
      } catch (error) {
        // 多个窗口共用浏览器配额，实际余量可能低于单份快照的预算。
        // 只压缩能从磁盘恢复的干净标签，保留所有未保存文本再试一次。
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') return false;
        const tabs = session.tabs.map((tab) => canReload(tab) ? degradeTab(tab) : tab);
        const compact = serializeSession({ ...session, tabs }, options.transferReceipt);
        if (compact === null || compact.length >= raw.length) return false;
        localStorage.setItem(sessionKey(label), compact);
      }
      return true;
    }
    if (options.requireComplete || options.transferReceipt) return false;
    const partial = partialSnapshot(session, loadSession(label));
    if (partial !== null) localStorage.setItem(sessionKey(label), partial);
    return false;
  } catch {
    return false;
  }
}

export interface TabTransfer {
  id: string;
  expiresAt: number;
}

const transferKey = (ticket: TabTransfer) => `folia.transfer.${ticket.id}`;

// 目标提交和源窗口超时回收必须互斥。先获得锁的一方完成裁决，后到的请求
// 即使已经进入事件队列也不能再接管。锁内只做同步操作，不等待另一个窗口。
export async function acceptTabTransfer(ticket: TabTransfer, accept: () => boolean): Promise<void> {
  const key = transferKey(ticket);
  await navigator.locks.request(key, () => {
    if (localStorage.getItem(key) !== 'pending' || Date.now() >= ticket.expiresAt) return;
    // 接收快照本身也包含回执。即使窗口在两笔存储操作之间退出，源窗口还能核实结果。
    localStorage.setItem(key, accept() ? 'ok' : 'no');
  });
}

export async function awaitTransferReceipt(
  targetLabel: string,
  ticket: TabTransfer,
  send: () => Promise<void>,
): Promise<void> {
  if (!navigator.locks) throw new Error('当前窗口不支持安全移交标签');
  const key = transferKey(ticket);
  localStorage.setItem(key, 'pending');
  const confirmed = await new Promise<boolean>((resolve, reject) => {
    let settling = false;
    const finish = () => {
      if (settling) return;
      settling = true;
      window.removeEventListener('storage', onChange);
      window.clearTimeout(timeout);
      void navigator.locks.request(key, () => {
        const status = localStorage.getItem(key);
        // 超时取得锁时，目标若还没提交，先撤销凭据，再允许源标签重新编辑。
        localStorage.removeItem(key);
        if (status === 'ok') return true;
        try {
          return JSON.parse(storedSnapshot(targetLabel) ?? 'null')?.transferReceipt === ticket.id;
        } catch { return false; }
      }).then(resolve, reject);
    };
    const onChange = (event: StorageEvent) => {
      if (event.key === key && (event.newValue === 'ok' || event.newValue === 'no')) finish();
    };
    const timeout = window.setTimeout(finish, Math.max(0, ticket.expiresAt - Date.now()));
    window.addEventListener('storage', onChange);
    void send().catch(finish);
  });
  if (!confirmed) throw new Error('目标窗口未确认保存标签');
}

export function clearSession(label = 'main', expected?: string): void {
  try {
    if (expected !== undefined && storedSnapshot(label) !== expected) return;
    localStorage.removeItem(sessionKey(label));
  } catch {
    // 忽略。
  }
}
