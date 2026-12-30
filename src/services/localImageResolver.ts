import { invoke } from '@tauri-apps/api/core';
import { resolveLocalResourcePath } from './htmlPresentationService';
import { legacyAssetResourceUrl } from './legacyAssetUrl';

/**
 * ISS-206 / Issue #138：本地媒体解析通路由「convertFileSrc → asset 协议」
 * 改为「受控 Rust 命令 read_media_as_data_url 读字节 → data URL」。
 *
 * 原通路受 Tauri assetProtocol scope（仅 `$HOME/**`）限制：`$HOME` 之外的
 * 图片（/tmp、外置卷）一律 `asset protocol not configured to allow the
 * path` → `<img>` 加载失败 → 「图片数据损坏」占位。data URL 通路天然不受
 * scope 限制，且与 ISS-201「持久 IO 收敛到自定义命令」同向——命令端有
 * 绝对路径 / denied-root 黑名单 / 扩展名白名单 / 20MB 上限四层约束。
 *
 * 幂等：data:/blob:/http(s):/file:// 等外部 URL 原样跳过；旧 Tauri asset URL
 * 仅迁移到受控本地媒体读取，不再依赖整个 HOME 协议作用域。
 * 失败语义：命令 Err（超限 / 扩展名不支持 / 文件不存在）→ 返回 null →
 * 保留原 src，编辑器按既有占位逻辑显示。
 *
 * 缓存：模块级 path → data URL 缓存减少编辑器高频 sanitize 时的重复读盘，
 * 按条目数和字符串体积双重限制，保留最近访问项。避免一次打开大量大图后
 * 长期保留数 GB 的字符串。命令失败仍使用 30s TTL 负缓存。
 */
const DATA_URL_CACHE_LIMIT = 500;
const DATA_URL_CACHE_MAX_BYTES = 128 * 1024 * 1024;

// JS 字符串可能使用双字节编码，按每个 UTF-16 code unit 两字节保守记账。
// 条目数同时限制 Map 元数据；这是缓存体积预算，不是整个 WebView 的内存上限。
export class MediaDataUrlCache {
  private readonly entries = new Map<string, string>();
  private readonly maxBytes: number;
  private readonly maxEntries: number;
  private usedBytes = 0;

  constructor(maxBytes: number, maxEntries: number) {
    this.maxBytes = maxBytes;
    this.maxEntries = maxEntries;
  }

  private cost(path: string, dataUrl: string): number {
    return 2 * (path.length + dataUrl.length);
  }

  get(path: string): string | undefined {
    const dataUrl = this.entries.get(path);
    if (dataUrl !== undefined) {
      this.entries.delete(path);
      this.entries.set(path, dataUrl);
    }
    return dataUrl;
  }

  set(path: string, dataUrl: string): void {
    this.remove(path);
    const bytes = this.cost(path, dataUrl);
    if (bytes > this.maxBytes || this.maxEntries <= 0) return;
    while (this.entries.size >= this.maxEntries || this.usedBytes + bytes > this.maxBytes) {
      const oldest = this.entries.keys().next().value;
      if (oldest === undefined) return;
      this.remove(oldest);
    }
    this.entries.set(path, dataUrl);
    this.usedBytes += bytes;
  }

  private remove(path: string): void {
    const dataUrl = this.entries.get(path);
    if (dataUrl === undefined) return;
    this.entries.delete(path);
    this.usedBytes -= this.cost(path, dataUrl);
  }
}

const dataUrlCache = new MediaDataUrlCache(DATA_URL_CACHE_MAX_BYTES, DATA_URL_CACHE_LIMIT);
const MAX_ACTIVE_MEDIA_READS = 4;
let activeMediaReads = 0;
const mediaReadWaiters = new Set<() => void>();

/** 大量不同资源同时出现时，最多发起四个原生读盘；同路径仍由 in-flight 表合并。 */
async function invokeMediaRead(path: string, hasConsumer: () => boolean): Promise<string | null> {
  if (activeMediaReads < MAX_ACTIVE_MEDIA_READS) {
    activeMediaReads++;
  } else {
    await new Promise<void>((resume) => mediaReadWaiters.add(resume));
  }
  try {
    // 等待期间 DOM 或文档可能已经替换；只撤销尚未开始且没有有效消费者的读取。
    if (!hasConsumer()) return null;
    const ext = path.split('.').pop()?.toLowerCase() ?? '';
    const mime = Object.hasOwn(AUDIO_VIDEO_MIME, ext) ? AUDIO_VIDEO_MIME[ext] : undefined;
    if (!mime) return await invoke<string>('read_media_as_data_url', { path });
    const data = await invoke<ArrayBuffer | Uint8Array | number[]>('read_presentation_resource', { path, mediaOnly: true });
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data);
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000) {
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    }
    return `data:${mime};base64,${btoa(binary)}`;
  } finally {
    const next = mediaReadWaiters.values().next().value;
    if (next) {
      mediaReadWaiters.delete(next);
      next(); // 将已使用的 slot 交给下一请求，不先释放计数。
    } else {
      activeMediaReads--;
    }
  }
}
// 并发去重：同一容器内多张相同 src 的 img 会在缓存写入前并发到达，
// in-flight 表把同路径请求合并为一次 IPC。
type MediaConsumer = () => boolean;
const inflightMedia = new Map<string, { request: Promise<string | null>; consumers: Set<MediaConsumer> }>();
// 负缓存：命令失败的 path → failedAt(ms)。编辑器高频输入路径下每次
// sanitize 都会触发 resolveLocalImages，一个 404 / 超限 / 不支持的图
// 若每次都重新 invoke 会反复空读盘；TTL 窗口内直接短路，过期后自然
// 重试，给临时性错误（文件被占用、上次超限后已缩小）恢复机会。
const negativeCache = new Map<string, { at: number; reason: string }>();

const AUDIO_VIDEO_MIME: Record<string, string> = { mp4: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg', mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', m4a: 'audio/mp4', aac: 'audio/aac' };
export const LOCAL_MEDIA_FAILURE_EVENT = 'folia-local-media-failure';
const NEGATIVE_CACHE_TTL_MS = 30_000;

async function readMediaAsDataUrl(absolutePath: string, isCurrent: MediaConsumer): Promise<string | null> {
  const cached = dataUrlCache.get(absolutePath);
  if (cached !== undefined) return cached;
  const pending = inflightMedia.get(absolutePath);
  if (pending) {
    pending.consumers.add(isCurrent);
    return pending.request;
  }
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) {
    // 纯 Web 环境（vite dev / 测试）没有 Tauri runtime，媒体通路不可用。
    // 逐次 O(1) 属性探测而非进程级 latch：Tauri 环境永不命中，Web 环境
    // 每次短路，无跨调用状态可残留。
    return null;
  }
  const failedAt = negativeCache.get(absolutePath);
  if (failedAt !== undefined && Date.now() - failedAt.at < NEGATIVE_CACHE_TTL_MS) {
    return null;
  }
  const consumers = new Set<MediaConsumer>([isCurrent]);
  const request = (async () => {
    try {
      const dataUrl = await invokeMediaRead(absolutePath, () => {
        const valid = [...consumers].some((consumer) => consumer());
        // 撤销后立即允许同一路径的新消费者建立新请求，不等待旧 Promise 清理。
        if (!valid && inflightMedia.get(absolutePath)?.consumers === consumers) {
          inflightMedia.delete(absolutePath);
        }
        return valid;
      });
      if (dataUrl === null) return null; // 取消不是读取失败，不写入负缓存。
      dataUrlCache.set(absolutePath, dataUrl);
      negativeCache.delete(absolutePath);
      return dataUrl;
    } catch (error) {
      // 命令 Err（超限 / 不支持扩展名 / 不存在 / denied root）→ 记入负
      // 缓存后保留原 src（编辑器按既有占位逻辑显示）。失败只缓存 TTL
      // 窗口，不进成功缓存。
      if (negativeCache.size >= DATA_URL_CACHE_LIMIT) negativeCache.clear();
      negativeCache.set(absolutePath, { at: Date.now(), reason: /exceeds the|byte limit/i.test(String(error)) ? 'oversize' : 'unavailable' });
      return null;
    }
  })();
  inflightMedia.set(absolutePath, { request, consumers });
  try {
    return await request;
  } finally {
    if (inflightMedia.get(absolutePath)?.consumers === consumers) inflightMedia.delete(absolutePath);
  }
}

/**
 * `true` if `rawSrc` is an absolute URL, data URI, blob URI, protocol-relative
 * URL, or hash-only fragment that must be left untouched (not a local relative
 * path). Recognized legacy Tauri URLs are handled first by resolveSingleUrl;
 * other asset-scheme values must never fall through to relative paths.
 */
function isExternalOrDataUrl(rawSrc: string): boolean {
  const value = rawSrc.trim();
  if (!value) return true;
  return (
    value.startsWith('data:') ||
    value.startsWith('blob:') ||
    value.startsWith('http://') ||
    value.startsWith('https://') ||
    value.startsWith('file://') ||
    value.startsWith('//') ||
    value.startsWith('#') ||
    value.startsWith('asset:') ||
    value.startsWith('http://asset.localhost') ||
    value.startsWith('https://asset.localhost')
  );
}

/** Resolve a single relative URL to a data URL, or `null` if it must be left as-is. */
async function resolveSingleUrl(rawSrc: string, filePath: string, isCurrent: MediaConsumer, onFailure: (reason: string) => void): Promise<string | null> {
  const legacy = legacyAssetResourceUrl(rawSrc);
  if (legacy === undefined && isExternalOrDataUrl(rawSrc)) {
    if (/^(?:asset:|https?:\/\/asset\.localhost(?:[/:?#]|$))/i.test(rawSrc.trim()) && isCurrent()) onFailure('unavailable');
    return null;
  }
  const absolutePath = resolveLocalResourcePath(filePath, legacy ?? rawSrc);
  if (!absolutePath) { if (isCurrent()) onFailure('unavailable'); return null; }
  const result = await readMediaAsDataUrl(absolutePath, isCurrent);
  if (result === null && isCurrent()) onFailure(negativeCache.get(absolutePath)?.reason ?? 'unavailable');
  return result;
}

/**
 * Vditor IR keeps the original Markdown image destination in a sibling marker.
 * A later DOMPurify pass may remove the already-resolved `data:` src while
 * leaving that marker intact. Recover only relative marker values here; the
 * normal sensitive-path guard still runs inside resolveSingleUrl().
 */
function getVditorIrImageMarkerSource(image: Element): string | null {
  const irNode = image.closest('.vditor-ir__node[data-type="img"]');
  const marker = irNode?.querySelector('.vditor-ir__marker--link');
  const value = marker?.textContent?.trim();
  return value || null;
}

const SRCSET_DESCRIPTOR_PATTERN = /^\d+(\.\d+)?[wx]$/;
const SRCSET_WHITESPACE = /[\t\n\f\r ]/;

/** Data URL 的逗号属于 URL token；只有 descriptor 后或 URL 末尾的逗号才分隔候选。 */
function splitSrcsetCandidates(raw: string): string[] {
  const candidates: string[] = [];
  let start = 0;
  while (start < raw.length) {
    while (start < raw.length && (raw[start] === ',' || SRCSET_WHITESPACE.test(raw[start]))) start++;
    if (start >= raw.length) break;
    let search = start;
    if (raw.slice(start, start + 5).toLowerCase() === 'data:') {
      while (search < raw.length && !SRCSET_WHITESPACE.test(raw[search])) search++;
      let urlEnd = search;
      while (urlEnd > start && raw[urlEnd - 1] === ',') urlEnd--;
      if (urlEnd < search) {
        candidates.push(raw.slice(start, urlEnd));
        start = search;
        continue;
      }
    }
    const comma = raw.indexOf(',', search);
    if (comma < 0) {
      candidates.push(raw.slice(start));
      break;
    }
    candidates.push(raw.slice(start, comma));
    start = comma + 1;
  }
  return candidates;
}


/** Resolve every candidate URL inside a `srcset` attribute (`./a.webp 1x, ./b.webp 2x`). */
async function resolveSrcset(raw: string, filePath: string, isCurrent: MediaConsumer, onFailure: (reason: string) => void): Promise<string> {
  let changed = false;
  const candidates = await Promise.all(
    splitSrcsetCandidates(raw).map(async (candidate) => {
      const trimmed = candidate.trim();
      if (!trimmed) return '';
      // A srcset entry is `url [descriptor]` where descriptor is `1x` / `100w`.
      // Only treat the last token as a descriptor when it matches that shape,
      // so URLs containing spaces (rare, non-spec) are not mis-split.
      const lastSpace = trimmed.lastIndexOf(' ');
      let urlPart = trimmed;
      let descriptor = '';
      if (lastSpace > 0 && SRCSET_DESCRIPTOR_PATTERN.test(trimmed.slice(lastSpace + 1))) {
        urlPart = trimmed.slice(0, lastSpace);
        descriptor = trimmed.slice(lastSpace + 1);
      }
      const resolved = await resolveSingleUrl(urlPart, filePath, isCurrent, onFailure);
      if (resolved === null) return trimmed; // external / traversal-protected — keep original
      changed = true;
      return descriptor ? `${resolved} ${descriptor}` : resolved;
    }),
  );
  return changed ? candidates.filter(Boolean).join(', ') : raw;
}

/** Resolve relative `url(...)` references inside CSS (inline `style` or `<style>` text). */
async function resolveCssUrls(text: string, filePath: string, isCurrent: MediaConsumer, onFailure: (reason: string) => void): Promise<string> {
  const replacements = await Promise.all(
    Array.from(text.matchAll(/url\(\s*(['"]?)([^'")]+)\1\s*\)/g)).map(async (match) => {
      const resolved = await resolveSingleUrl(match[2], filePath, isCurrent, onFailure);
      return resolved === null ? null : { full: match[0], resolved };
    }),
  );
  let result = text;
  for (const replacement of replacements) {
    if (!replacement) continue;
    result = result.replace(replacement.full, `url(${replacement.resolved})`);
  }
  return result;
}

/**
 * Resolve local relative media references inside a container element so they
 * can be displayed by the WebView (ISS-206: via the controlled media command,
 * not the asset protocol).
 *
 * Covers `<img src>`, `<source src>`, `<video src>`, `<audio src>`, `<video poster>`, `srcset` candidates
 * (`<img>` / `<source>`), and CSS `background-image: url(...)` (both inline
 * `style` attributes and `<style>` blocks). Each relative path is resolved
 * against the currently-open file's directory, then loaded through the
 * `read_media_as_data_url` command.
 *
 * Idempotent: external URLs / data URIs are left untouched; recognized legacy
 * desktop asset URLs are migrated through the same controlled media path.
 * Paths that traverse into sensitive directories (see `isSensitivePath` in
 * `htmlPresentationService`) are refused and the original attribute is
 * preserved.
 */
// 同一 DOM 容器可能被不同标签/重渲染复用；异步 IO 结果只能提交给最新一轮。
const latestMediaPass = new WeakMap<HTMLElement, symbol>();
const latestMediaTarget = new WeakMap<Element, Map<string, symbol>>();

export async function resolveLocalImages(
  container: HTMLElement,
  filePath: string | undefined,
): Promise<void> {
  const pass = Symbol();
  latestMediaPass.set(container, pass);
  if (typeof window === 'undefined' || !('__TAURI_INTERNALS__' in window)) return;
  if (!filePath) {
    const unresolved = Array.from(container.querySelectorAll('img, source, video, audio')).some((el) =>
      ['src', 'poster'].some((attr) => {
        const raw = el.getAttribute(attr);
        return Boolean(el.getAttribute(`data-folia-legacy-${attr}`) || (raw && (!isExternalOrDataUrl(raw) || /^(?:asset:|https?:\/\/asset\.localhost(?:[/:?#]|$))/i.test(raw.trim()))));
      }),
    );
    if (unresolved) container.dispatchEvent(new CustomEvent(LOCAL_MEDIA_FAILURE_EVENT, { detail: 'unavailable' }));
    return;
  }
  let failure = '';
  const reportFailure = (reason: string) => { if (reason === 'oversize' || !failure) failure = reason; };
  // Detached scratch containers are valid render targets. A mounted pane that
  // leaves the document, however, no longer needs its queued reads.
  const mountedAtStart = container.isConnected;

  function claim(element: Element, property: string): () => boolean {
    let targets = latestMediaTarget.get(element);
    if (!targets) {
      targets = new Map();
      latestMediaTarget.set(element, targets);
    }
    targets.set(property, pass);
    return () => latestMediaPass.get(container) === pass &&
      latestMediaTarget.get(element)?.get(property) === pass && container.contains(element) &&
      (!mountedAtStart || container.isConnected);
  }

  // Single-attribute media sources. Query all img nodes because Vditor's
  // post-render sanitizer may have removed an already-resolved src; in that
  // case the original relative destination is recovered from its IR marker.
  const singleAttrSelectors: Array<{ selector: string; attr: string }> = [
    { selector: 'img', attr: 'src' },
    { selector: 'source[src], source[data-folia-legacy-src]', attr: 'src' },
    { selector: 'video[src], audio[src], video[data-folia-legacy-src], audio[data-folia-legacy-src]', attr: 'src' },
    { selector: 'video[poster], video[data-folia-legacy-poster]', attr: 'poster' },
  ];
  const singleAttrTasks: Array<Promise<void>> = [];
  for (const { selector, attr } of singleAttrSelectors) {
    container.querySelectorAll(selector).forEach((el) => {
      const stillCurrent = claim(el, attr);
      const original = el.getAttribute(attr);
      const handoff = el.getAttribute(`data-folia-legacy-${attr}`);
      let legacyValue: string | null = null;
      if (handoff !== null) {
        try { legacyValue = decodeURIComponent(handoff); } catch { reportFailure('unavailable'); }
      }
      const raw = original ?? legacyValue ?? (selector === 'img' ? getVditorIrImageMarkerSource(el) : null);
      if (!raw) return;
      singleAttrTasks.push(
        resolveSingleUrl(raw, filePath, () => stillCurrent() && el.getAttribute(attr) === original &&
          (original !== null || (handoff !== null ? el.getAttribute(`data-folia-legacy-${attr}`) === handoff : getVditorIrImageMarkerSource(el) === raw)), reportFailure).then((resolved) => {
          if (resolved !== null && stillCurrent() && el.getAttribute(attr) === original &&
              (original !== null || (handoff !== null ? el.getAttribute(`data-folia-legacy-${attr}`) === handoff : getVditorIrImageMarkerSource(el) === raw))) {
            el.setAttribute(attr, resolved);
            el.removeAttribute(`data-folia-legacy-${attr}`);
            if (el instanceof HTMLSourceElement && el.parentElement instanceof HTMLMediaElement && el.isConnected) el.parentElement.load();
          }
        }),
      );
    });
  }

  const srcsetTasks: Array<Promise<void>> = [];
  container.querySelectorAll('img[srcset], source[srcset]').forEach((el) => {
    const stillCurrent = claim(el, 'srcset');
    const raw = el.getAttribute('srcset');
    if (!raw) return;
    srcsetTasks.push(
      resolveSrcset(raw, filePath, () => stillCurrent() && el.getAttribute('srcset') === raw, reportFailure).then((resolved) => {
        if (resolved !== raw && stillCurrent() && el.getAttribute('srcset') === raw) {
          el.setAttribute('srcset', resolved);
        }
      }),
    );
  });

  const styleTasks: Array<Promise<void>> = [];
  container.querySelectorAll<HTMLElement>('[style]').forEach((el) => {
    const stillCurrent = claim(el, 'style');
    const style = el.getAttribute('style');
    if (!style || !style.includes('url(')) return;
    styleTasks.push(
      resolveCssUrls(style, filePath, () => stillCurrent() && el.getAttribute('style') === style, reportFailure).then((resolved) => {
        if (resolved !== style && stillCurrent() && el.getAttribute('style') === style) {
          el.setAttribute('style', resolved);
        }
      }),
    );
  });

  const styleBlockTasks: Array<Promise<void>> = [];
  container.querySelectorAll('style').forEach((styleEl) => {
    const stillCurrent = claim(styleEl, 'styleText');
    const text = styleEl.textContent;
    if (!text || !text.includes('url(')) return;
    styleBlockTasks.push(
      resolveCssUrls(text, filePath, () => stillCurrent() && styleEl.textContent === text, reportFailure).then((resolved) => {
        if (resolved !== text && stillCurrent() && styleEl.textContent === text) {
          styleEl.textContent = resolved;
        }
      }),
    );
  });

  await Promise.all([...singleAttrTasks, ...srcsetTasks, ...styleTasks, ...styleBlockTasks]);
  if (latestMediaPass.get(container) === pass && (!mountedAtStart || container.isConnected)) {
    container.dispatchEvent(new CustomEvent(LOCAL_MEDIA_FAILURE_EVENT, { detail: failure }));
  }
}
