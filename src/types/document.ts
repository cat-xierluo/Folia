export interface OpenedFile {
  path: string;
  /** 未命名恢复副本的原资源位置。仅用于解析相对引用，严禁作为写入路径。 */
  resourceBasePath?: string;
  name: string;
  content: string;
  dirty: boolean;
  lastSavedContent: string;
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
