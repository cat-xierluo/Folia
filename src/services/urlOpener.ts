import { diagnosticLog } from './diagnosticLog';

let cachedIsTauri: boolean | undefined;

/**
 * ISS-197：以 `__TAURI_INTERNALS__` 判定 Tauri 运行时。
 * 旧实现用「import('@tauri-apps/api/core') 是否成功」探测——该包在纯浏览器
 * / e2e 构建同样可解析，判定恒真，导致浏览器预览下 openExternalUrl 走
 * plugin-opener invoke 抛 unhandled rejection。与 fileService 等保持同一口径。
 */
function isTauriRuntime(): boolean {
  if (cachedIsTauri === undefined) {
    cachedIsTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
  }
  return cachedIsTauri;
}

/** 允许交给系统 opener / 写入导出文档的外部链接协议白名单。 */
const ALLOWED_EXTERNAL_SCHEMES = new Set(['https:', 'http:', 'mailto:', 'tel:']);

/**
 * 外部链接白名单判定：只有 https/http/mailto/tel 可打开或写入导出文件。
 * javascript:/data:/file: 等一律拒绝；http(s) 还必须有 host，
 * 避免 `https:///path` 之类畸形链接被系统 opener 误解析。
 */
export function isAllowedExternalUrl(url: string): boolean {
  if (!url || typeof url !== 'string') return false;
  let parsed: URL;
  try {
    parsed = new URL(url.trim());
  } catch {
    return false;
  }
  if (!ALLOWED_EXTERNAL_SCHEMES.has(parsed.protocol)) return false;
  if ((parsed.protocol === 'https:' || parsed.protocol === 'http:') && (!parsed.hostname || !/^https?:\/\/[^/\s]/i.test(url.trim()))) return false;
  return true;
}

export type DocumentLinkKind = 'external' | 'anchor' | 'relative-document' | 'blocked';

/**
 * 文档内链接分类：锚点走页内滚动，相对 Markdown 链接走应用内打开，
 * 白名单外部链接才交给系统 opener，其余（危险协议、协议相对 URL、
 * 相对非文档链接）一律拦截，不送系统。
 */
export function classifyDocumentLink(href: string): DocumentLinkKind {
  const value = href?.trim() ?? '';
  if (!value) return 'blocked';
  if (value.startsWith('#')) return 'anchor';
  if (isAllowedExternalUrl(value)) return 'external';
  // 协议相对 URL（//host/path）与带 scheme 的非白名单链接都拦截。
  if (value.startsWith('//') || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(value)) return 'blocked';
  const pathPart = value.split('#')[0].split('?')[0];
  if (/\.(md|markdown)$/i.test(pathPart)) return 'relative-document';
  return 'blocked';
}

/**
 * 把相对文档链接解析为绝对路径（相对当前文档所在目录）。
 * 支持 ../ 与 ./、百分号解码、Windows 分隔符；无当前文档路径时返回 null。
 */
export function resolveRelativeDocumentPath(href: string, filePath?: string): string | null {
  if (!filePath) return null;
  const rawPath = href.trim().split('#')[0].split('?')[0];
  let decoded: string;
  try {
    decoded = decodeURIComponent(rawPath);
  } catch {
    decoded = rawPath;
  }
  const separator = filePath.includes('\\') && !filePath.includes('/') ? '\\' : '/';
  const dirParts = filePath.split(/[\\/]/).slice(0, -1);
  const parts = [...dirParts];
  for (const segment of decoded.split(/[\\/]/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      // 不越过根目录 / 盘符。
      if (parts.length > 1 || (parts.length === 1 && parts[0] !== '')) parts.pop();
      continue;
    }
    parts.push(segment);
  }
  const resolved = parts.join(separator);
  return resolved || null;
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!url || typeof url !== 'string') return;
  if (!isAllowedExternalUrl(url)) {
    // 诊断只记事件名，不记 URL 本身（可能含敏感路径/参数）。
    diagnosticLog.record('link-blocked');
    return;
  }
  try {
    if (isTauriRuntime()) {
      const { openUrl } = await import('@tauri-apps/plugin-opener');
      await openUrl(url);
    } else {
      window.open(url, '_blank', 'noreferrer');
    }
  } catch (error) {
    diagnosticLog.record('link-open-error');
    throw error;
  }
}
