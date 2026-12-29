import type { SessionState, PersistedSession, Tab } from '../types/session';
import { DRAFT_PERSIST_MAX_BYTES, hasExternalConflict } from '../types/session';

export const SESSION_STORAGE_KEY = 'folia.session.v1';
const WINDOW_PREFIX = SESSION_STORAGE_KEY + '.window.';
const transferKey = (id: string) => `folia.transfer.${id}`;
function awaitingConfirmation(id: string): boolean {
  const marker = localStorage.getItem(transferKey(id));
  return marker === 'pending' || marker === 'claim';
}

// 每个窗口只写自己的会话。加载时恢复待确认的回执，普通备份无需重读整份 JSON。
const outstanding = new Map<string, string[]>();

function rememberReceipts(label: string, ids?: string[]) {
  if (Array.isArray(ids) && ids.length) outstanding.set(label, ids.filter((id) => typeof id === 'string'));
  else outstanding.delete(label);
}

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
    rememberReceipts(label, parsed.transferReceipts);
    // 单个损坏条目不能拖累其余有效草稿。旧版本可能没有保存基线。
    const restore = (tabs: Tab[]) => tabs.filter((tab) =>
      typeof tab?.id === 'string' && typeof tab.file?.path === 'string'
      && typeof tab.file.name === 'string' && typeof tab.file.content === 'string'
    ).map((tab) => {
      if (typeof tab.file.lastSavedContent !== 'string') {
        // 缺失的基线不能当作已确认的空文件，否则会把云端占位空读当成版本一致。
        if (tab.file.dirty && tab.file.path && tab.file.fileType !== 'docx') tab.autoSaveGuard = 'conflict';
        tab.file.lastSavedContent = tab.file.dirty ? '' : tab.file.content;
      }
      // 旧版会话剥离了 DOCX 预览，却仍把它标成可直接恢复。重启时也允许失效路径重试一次。
      const needsDocx = tab.file.fileType === 'docx' && tab.file.docxHtml === undefined;
      const restored = { ...tab, isPlaceholder: tab.isPlaceholder ?? false };
      if (needsDocx) restored.draftPersisted = false;
      if (!restored.draftPersisted && !tab.file.content && tab.file.path) delete restored.pathInvalid;
      return restored;
    });
    return {
      tabs: restore(parsed.tabs),
      ...(Array.isArray(parsed.transferBackups) && parsed.transferBackups.length
        ? { transferBackups: restore(parsed.transferBackups) } : {}),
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
  return Boolean(tab.file.path) && !tab.pathInvalid && !tab.file.dirty && !hasExternalConflict(tab);
}

function degradeTab(tab: Tab): Tab {
  return { ...tab, draftPersisted: false, file: { ...tab.file, content: '', lastSavedContent: '' } };
}

function textSize(tab: Tab): number {
  return tab.file.content.length + tab.file.lastSavedContent.length;
}

function serializeSession(session: SessionState, receipts?: string[], compact = false): string | null {
  const prepare = (tab: Tab) => {
    const copy = { ...tab, file: omitDocxHtml(tab.file) };
    if (tab.file.fileType === 'docx' && tab.file.path) return degradeTab(copy);
    if (canReload(tab) && (compact || tab.file.content.length > DRAFT_PERSIST_MAX_BYTES)) return degradeTab(copy);
    return copy;
  };
  const tabs = session.tabs.map(prepare);
  // 接收方可能已改写原文件。即使是干净的文本备份，也不能用未来的磁盘内容替换。
  const backups = session.transferBackups?.map((tab) =>
    tab.file.fileType === 'docx' ? prepare(tab) : { ...tab, file: omitDocxHtml(tab.file) });

  // 超大未保存正文已必然超限，避免每次停顿都在主线程构造多 MB 的无用 JSON。
  const backupSize = backups?.reduce((sum, tab) => sum + textSize(tab), 0) ?? 0;
  const text = tabs.reduce((sum, tab) => sum + (canReload(tab) ? 0 : textSize(tab)), backupSize);
  if (text > SESSION_PERSIST_MAX_BYTES) {
    return null;
  }
  const persisted: PersistedSession = {
    version: 1,
    activeTabId: session.activeTabId,
    recentFiles: session.recentFiles,
    tabs,
    transferBackups: backups?.length ? backups : undefined,
    transferReceipts: receipts?.length ? receipts : undefined,
  };
  const raw = JSON.stringify(persisted);
  if (raw.length <= SESSION_PERSIST_MAX_BYTES) return raw;

  // 每次只计算被降级标签的实际 JSON 长度差（包括转义字符），避免逐轮序列化整份会话。
  const candidates = tabs.map((tab, index) => ({ tab, index }))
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
    const receipts = outstanding.get(label)?.filter(awaitingConfirmation) ?? [];
    if (options.transferReceipt && !receipts.includes(options.transferReceipt)) receipts.push(options.transferReceipt);
    const raw = serializeSession(session, receipts);
    if (raw !== null) {
      try {
        localStorage.setItem(sessionKey(label), raw);
      } catch (error) {
        // 多个窗口共用浏览器配额，实际余量可能低于单份快照的预算。
        // 只压缩能从磁盘恢复的干净标签，保留所有未保存文本再试一次。
        if (!(error instanceof DOMException) || error.name !== 'QuotaExceededError') return false;
        const compact = serializeSession(session, receipts, true);
        if (compact === null || compact.length >= raw.length) return false;
        localStorage.setItem(sessionKey(label), compact);
      }
      // 写入失败不能给后续普通备份留下虚假的成功回执。
      rememberReceipts(label, receipts);
      return true;
    }
    if (options.requireComplete || receipts.length || session.transferBackups?.length) return false;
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

// 目标提交和源窗口超时回收必须互斥。先获得锁的一方完成裁决，后到的请求
// 即使已经进入事件队列也不能再接管。锁内只做同步操作，不等待另一个窗口。
export async function acceptTabTransfer(ticket: TabTransfer, accept: () => boolean): Promise<void> {
  const key = transferKey(ticket.id);
  await navigator.locks.request(key, () => {
    if (localStorage.getItem(key) !== 'pending' || Date.now() >= ticket.expiresAt) return;
    // 先标记已开始接收。重复事件不再进入；后续快照消失时也能区分从未送达与结果未知。
    localStorage.setItem(key, 'claim');
    // 成功回执已随正文原子写入，只需单独通知拒收。
    if (!accept()) localStorage.setItem(key, 'no');
  });
}

/** 已发出移交请求，但无法核实接收状态。调用方不能直接恢复原标签。 */
export class TransferUnconfirmedError extends Error {}

function hasReceipt(raw: string | null, id: string): boolean {
  if (raw === null) return false;
  const data: unknown = JSON.parse(raw);
  if (!isPersistedSession(data) || (data.transferReceipts !== undefined && !Array.isArray(data.transferReceipts))) {
    throw new Error('接收快照不可用');
  }
  return data.transferReceipts?.includes(id) ?? false;
}

export async function awaitTransferReceipt(
  targetLabel: string,
  ticket: TabTransfer,
  send: () => Promise<void>,
): Promise<void> {
  if (!navigator.locks) throw new Error('当前窗口不支持安全移交标签');
  const key = transferKey(ticket.id);
  const target = sessionKey(targetLabel);
  localStorage.setItem(key, 'pending');
  const confirmed = await new Promise<boolean>((resolve, reject) => {
    let settled = false;
    let checking = false;
    let observed = false;
    let retries = 0;
    const stop = () => {
      settled = true;
      window.removeEventListener('storage', onChange);
      window.clearTimeout(timeout);
    };
    const finish = async () => {
      if (settled || checking) return;
      checking = true;
      try {
        const accepted = await navigator.locks.request(key, () => {
          // 这里必须区分不存在和读取异常。后者不能作为恢复原标签的依据。
          // 回收窗口时先把回执转到交接键再移除快照，此处按相反顺序读取。
          const snapshot = observed ? null : localStorage.getItem(target);
          const marker = observed ? 'ok' : localStorage.getItem(key);
          const received = marker === 'ok' || hasReceipt(snapshot, ticket.id);
          if (!received && marker !== 'pending' && marker !== 'no') throw new TransferUnconfirmedError();
          try {
            localStorage.removeItem(key);
          } catch (error) {
            if (!received && Date.now() < ticket.expiresAt) throw error;
          }
          return received;
        });
        stop();
        resolve(accepted || observed);
      } catch {
        checking = false;
        if (observed) {
          stop();
          resolve(true);
        } else if (retries < 3) {
          // 读取或锁临时不可用时保留原备份。到期后再试，避免提前交还仍有效的凭据。
          const delay = Math.max(ticket.expiresAt - Date.now(), 300 * 2 ** retries++);
          window.clearTimeout(timeout);
          timeout = window.setTimeout(finish, delay);
        } else {
          stop();
          reject(new TransferUnconfirmedError('无法确认标签移交状态'));
        }
      }
    };
    const onChange = (event: StorageEvent) => {
      if (event.key === key && event.newValue === 'ok') {
        observed = true;
        void finish();
      } else if (event.key === target) {
        try {
          if (!hasReceipt(event.newValue, ticket.id)) return;
        } catch { return; } // 等超时后在锁内核对实际存储。
        observed = true;
        void finish();
      } else if (event.key === key && event.newValue === 'no') {
        void finish();
      }
    };
    let timeout = window.setTimeout(finish, Math.max(0, ticket.expiresAt - Date.now()));
    window.addEventListener('storage', onChange);
    void Promise.resolve().then(send).catch(finish);
  });
  if (!confirmed) throw new Error('目标窗口未确认保存标签');
}

export function clearSession(label = 'main', expected?: string): void {
  try {
    const raw = localStorage.getItem(sessionKey(label));
    if (expected !== undefined && raw !== expected) return;
    // 独立接收窗口可能先于源窗口关闭。主窗口回收后仍要保留它的成功凭据。
    // 写入失败会直接跳到 catch，保留含回执的原快照供源端重查。
    if (raw) {
      const snapshot: unknown = JSON.parse(raw);
      if (isPersistedSession(snapshot) && Array.isArray(snapshot.transferReceipts)) {
        for (const id of snapshot.transferReceipts) {
          if (typeof id === 'string' && awaitingConfirmation(id)) localStorage.setItem(transferKey(id), 'ok');
        }
      }
    }
    if (localStorage.getItem(sessionKey(label)) !== raw) return;
    localStorage.removeItem(sessionKey(label));
    outstanding.delete(label);
  } catch {
    // 忽略。
  }
}
