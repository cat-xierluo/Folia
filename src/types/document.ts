export interface OpenedFile {
  path: string;
  /** 未命名恢复副本的原资源位置。仅用于解析相对引用，严禁作为写入路径。 */
  resourceBasePath?: string;
  name: string;
  content: string;
  dirty: boolean;
  lastSavedContent: string;
  /** 原始字节可由 lastSavedContent 还原时用 utf8，否则保存原件摘要。旧会话可能没有基线。 */
  diskBaseline?: 'utf8' | `sha256:${string}`;
  fileType: 'markdown' | 'html' | 'docx';
  docxHtml?: string;
}

export interface TocItem {
  level: number;
  text: string;
  id: string;
}

export function createEmptyFile(): OpenedFile {
  return { path: '', name: '未命名', content: '', dirty: false, lastSavedContent: '', fileType: 'markdown' };
}
