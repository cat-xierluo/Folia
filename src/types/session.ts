import type { OpenedFile } from './document';

/**
 * 编辑模式：所见即所得 / 源码。
 * 与 components/Toolbar.tsx 的 EditorMode 结构一致；Task 4 改造时统一让 Toolbar 从此处 import。
 */
export type EditorMode = 'wysiwyg' | 'source';

/** 右侧面板模式。从 app/AppLayout.tsx:82 迁移。 */
export type RightPanelMode = 'none' | 'word' | 'wechat';

export interface Tab {
  id: string;
  file: OpenedFile;
  editorMode: EditorMode;
  rightPanelMode: RightPanelMode;
  /** 标签是否包含可直接使用的正文。仅保留路径、等待重读时为 false。 */
  draftPersisted: boolean;
  /** 是否占位标签（bootstrap/关到最后一个时补的空标签）。占位时显示最近文件首页，而非编辑器。 */
  isPlaceholder: boolean;
  /** 新草稿或欢迎占位页的发起标签；仅保存 ID，不保存文件快照。 */
  originTabId?: string;
  /** 文件路径失效（磁盘文件被删 / 移动，重读失败）时为 true，UI 提示「文件已丢失」并引导另存为。 */
  pathInvalid?: boolean;
  /** 接管快照或等待重读时，首次自动写入先核对磁盘。忽略只隐藏提示，不能自动覆盖。 */
  autoSaveGuard?: 'verify' | 'conflict' | 'dismissed';
}

export function hasExternalConflict(tab: Tab | undefined): boolean {
  return tab?.autoSaveGuard === 'conflict' || tab?.autoSaveGuard === 'dismissed';
}

export interface RecentFileEntry {
  path: string;
  name: string;
  openedAt: number;
}

export interface SessionState {
  tabs: Tab[];
  activeTabId: string;
  recentFiles: RecentFileEntry[];
  /** 移交归属未知的源端备份，不自动成为可编辑标签。 */
  transferBackups?: Tab[];
}

/** localStorage 持久化结构（带版本号，用于 schema 校验与未来迁移）。 */
export interface PersistedSession extends SessionState {
  version: 1;
  /** 与完整接收快照一起提交，保留到各源窗口确认。 */
  transferReceipts?: string[];
}

/** 可重读的干净文档超过此长度时只存路径。未保存草稿只受会话总预算约束。 */
export const DRAFT_PERSIST_MAX_BYTES = 256 * 1024;
/** 标签总数上限，超出 LRU 关最旧非激活标签。 */
export const MAX_TABS = 12;
/** 最近文件历史上限。 */
export const MAX_RECENT_FILES = 20;
