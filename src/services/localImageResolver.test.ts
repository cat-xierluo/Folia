import { readFileSync } from 'node:fs';
import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';

// ISS-206：本地媒体不再走 convertFileSrc → asset 协议（scope 仅 $HOME，
// 非 HOME 目录文档的图片全部加载失败），改由受控 Rust 命令
// `read_media_as_data_url` 读字节转 data URL。测试 mock 的是
// @tauri-apps/api/core 的 `invoke`，并记录每次收到的路径供断言。

const invokedPaths: string[] = [];

const SUPPORTED_MEDIA_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'svg', 'avif']);

function mockReadMediaAsDataUrl(path: string): string {
  invokedPaths.push(path);
  const ext = path.split('.').pop()?.toLowerCase() ?? '';
  // 与 Rust media_mime_type 白名单对齐：不支持的扩展名抛错（前端保留原 src）。
  if (!SUPPORTED_MEDIA_EXT.has(ext)) {
    throw new Error(`unsupported media extension: ${path}`);
  }
  const mime = ext === 'jpg' || ext === 'jpeg'
    ? 'image/jpeg'
    : ext === 'svg'
      ? 'image/svg+xml'
      : ext === 'webp'
        ? 'image/webp'
        : ext === 'gif'
          ? 'image/gif'
          : 'image/png';
  // base64('fake') —— 内容无关紧要，断言只看 data URL 前缀与 invoke 路径。
  return `data:${mime};base64,ZmFrZQ==`;
}

describe('resolveLocalImages (ISS-206 data URL 通路)', () => {
  let originalInternals: unknown;

  beforeEach(() => {
    invokedPaths.length = 0;
    originalInternals = (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
  });

  afterEach(() => {
    (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = originalInternals;
    vi.restoreAllMocks();
  });

  async function importFresh(readMedia: (path: string) => string | Promise<string> = mockReadMediaAsDataUrl): Promise<typeof import('./localImageResolver')> {
    vi.resetModules();
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: vi.fn(async (cmd: string, args: { path: string }) => {
        expect(cmd).toBe('read_media_as_data_url');
        return readMedia(args.path);
      }),
    }));
    return import('./localImageResolver');
  }

  function createContainerWithImages(images: Array<{ src: string; alt?: string }>): HTMLElement {
    const container = document.createElement('div');
    for (const { src, alt } of images) {
      const img = document.createElement('img');
      img.setAttribute('src', src);
      if (alt) img.alt = alt;
      container.appendChild(img);
    }
    return container;
  }

  it('异目录另存后重新解析 HTML 样式和样式块时读取原图', async () => {
    const { resolveLocalImages } = await importFresh();
    const { rebaseDocumentResources } = await import('./rebaseDocumentResources');
    const original = '/case/附件/原件.html';
    const saved = '/case/副本/结果.html';
    const html = '<div style="background:url(./cover.png)">图一</div><style>.a {background:url(./bg.png)}</style>';
    const container = document.createElement('div');
    container.innerHTML = await rebaseDocumentResources(html, original, saved, 'html');
    await resolveLocalImages(container, saved);
    expect(invokedPaths.slice().sort()).toEqual(['/case/附件/bg.png', '/case/附件/cover.png']);
    expect(container.querySelector('div')?.getAttribute('style')).toContain('data:image/png');
    expect(container.querySelector('style')?.textContent).toContain('data:image/png');
  });

  it('does nothing when filePath is undefined', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: './photo.webp' }]);
    await resolve(container, undefined);
    // The src attribute should still be the relative path
    expect(container.querySelector('img')?.getAttribute('src')).toBe('./photo.webp');
  });

  it('resolves relative image paths via the media data-url command', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: './photo.webp' }]);
    await resolve(container, '/Users/demo/docs/note.md');
    const img = container.querySelector('img');
    expect(img).toBeTruthy();
    expect(invokedPaths).toContain('/Users/demo/docs/photo.webp');
    expect(img!.getAttribute('src')).toBe('data:image/webp;base64,ZmFrZQ==');
  });

  it('resolves images in subdirectories', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: 'assets/images/logo.png' }]);
    await resolve(container, '/Users/demo/projects/readme.md');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,ZmFrZQ==');
    expect(invokedPaths).toContain('/Users/demo/projects/assets/images/logo.png');
  });

  it('resolves parent directory references', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: '../images/photo.jpg' }]);
    await resolve(container, '/Users/demo/docs/sub/notes.md');
    expect(invokedPaths).toContain('/Users/demo/docs/images/photo.jpg');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/jpeg;base64,ZmFrZQ==');
  });

  it('restores a sanitized Vditor IR image src from its relative Markdown marker', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    container.innerHTML = [
      '<span class="vditor-ir__node" data-type="img">',
      '<span class="vditor-ir__marker vditor-ir__marker--link">../../figures/screenshots/ch10/示例图片.png</span>',
      '<img alt="示例图片">',
      '</span>',
    ].join('');

    await resolve(container, '/Users/demo/project/manuscript/04-实战篇/ch10.md');

    expect(invokedPaths).toContain('/Users/demo/project/figures/screenshots/ch10/示例图片.png');
    const src = container.querySelector('img')?.getAttribute('src') ?? '';
    expect(src).toMatch(/^data:image\/png;base64,/);
  });

  it('does not restore a sanitized Vditor IR image marker that resolves into a sensitive path', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    container.innerHTML = [
      '<span class="vditor-ir__node" data-type="img">',
      '<span class="vditor-ir__marker vditor-ir__marker--link">../../../etc/passwd</span>',
      '<img alt="blocked">',
      '</span>',
    ].join('');

    await resolve(container, '/Users/demo/decks/case.md');

    expect(container.querySelector('img')?.hasAttribute('src')).toBe(false);
    expect(invokedPaths).toHaveLength(0);
  });

  it('resolves two-level parent references with Chinese file names (ISS-187)', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{
      src: '../../figures/screenshots/ch10/fig-ch10-s3-05-W2a请求权预选.png',
    }]);
    await resolve(
      container,
      '/Users/demo/法律 skill 书籍项目/manuscript/04-实战篇/ch10-鉴定式案例分析.md',
    );
    expect(invokedPaths).toContain(
      '/Users/demo/法律 skill 书籍项目/figures/screenshots/ch10/fig-ch10-s3-05-W2a请求权预选.png',
    );
    expect(container.querySelector('img')?.getAttribute('src')).toMatch(/^data:image\/png;base64,/);
  });

  it('migrates direct legacy and relative video/audio through the bounded media reader', async () => {
    vi.resetModules();
    const calls: Array<{ command: string; path: string; mediaOnly: boolean }> = [];
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: vi.fn(async (command: string, { path, mediaOnly }: { path: string; mediaOnly: boolean }) => {
        calls.push({ command, path, mediaOnly });
        return readFileSync(`src/services/__fixtures__/media-241/${path.endsWith('.mp4') ? 'clip.mp4' : 'silence.wav'}`);
      }),
    }));
    const { resolveLocalImages } = await import('./localImageResolver');
    const input = `<video src="asset://localhost/${encodeURIComponent('/case/clip.mp4')}"></video><audio src="./tone.wav"></audio>`;
    const container = document.createElement('div');
    container.innerHTML = input;
    await resolveLocalImages(container, '/case/note.md');
    expect(calls).toEqual([
      { command: 'read_presentation_resource', path: '/case/clip.mp4', mediaOnly: true },
      { command: 'read_presentation_resource', path: '/case/tone.wav', mediaOnly: true },
    ]);
    expect(container.querySelector('video')?.getAttribute('src')).toBe(`data:video/mp4;base64,${readFileSync('src/services/__fixtures__/media-241/clip.mp4').toString('base64')}`);
    expect(container.querySelector('audio')?.getAttribute('src')).toBe(`data:audio/wav;base64,${readFileSync('src/services/__fixtures__/media-241/silence.wav').toString('base64')}`);
    expect(input).toContain('asset://localhost/');
  });

  it('resolves a legacy media reference after the real preview sanitizer', async () => {
    vi.resetModules();
    const videoBytes = readFileSync('src/services/__fixtures__/media-241/clip.mp4');
    vi.doMock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => videoBytes) }));
    const { resolveLocalImages } = await import('./localImageResolver');
    const { sanitizeForVditor } = await import('./sanitizeService');
    const input = `<video controls src="asset://localhost/${encodeURIComponent('/case/clip.mp4')}"></video>`;
    const container = document.createElement('div');
    container.innerHTML = sanitizeForVditor(input);
    await resolveLocalImages(container, '/case/note.md');
    expect(container.querySelector('video')?.getAttribute('src')).toBe(`data:video/mp4;base64,${videoBytes.toString('base64')}`);
    expect(container.querySelector('video')?.hasAttribute('data-folia-legacy-src')).toBe(false);
  });

  it('migrates legacy desktop asset URLs through the controlled media command without double decoding', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const posix = '/Users/demo/docs/图片%20.png';
    const windows = 'C:\\Users\\demo\\docs\\photo.png';
    const container = createContainerWithImages([
      { src: `asset://localhost/${encodeURIComponent(posix)}` },
      { src: `http://asset.localhost/${encodeURIComponent(windows)}` },
      { src: `https://asset.localhost/${encodeURIComponent('/Users/demo/docs/banner.png')}` },
    ]);
    await resolve(container, '/case/note.md');
    expect(invokedPaths).toEqual([posix, 'C:/Users/demo/docs/photo.png', '/Users/demo/docs/banner.png']);
    expect([...container.querySelectorAll('img')].every((img) =>
      img.getAttribute('src')?.startsWith('data:image/png;base64,'))).toBe(true);
  });

  it('does not treat relative, protected or lookalike asset URLs as controlled local media', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const sources = [
      'asset://localhost/relative.png',
      `asset://localhost/${encodeURIComponent('/Users/demo/.ssh/private.png')}`,
      `https://asset.localhost.example/${encodeURIComponent('/Users/demo/docs/photo.png')}`,
      `http://asset.localhost:9999/${encodeURIComponent('/Users/demo/docs/photo.png')}`,
    ];
    const container = createContainerWithImages(sources.map((src) => ({ src })));
    await resolve(container, '/case/note.md');
    expect(invokedPaths).toEqual([]);
    expect([...container.querySelectorAll('img')].map((img) => img.getAttribute('src'))).toEqual(sources);
  });

  it('skips data: URIs', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: 'data:image/png;base64,abc123' }]);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,abc123');
    expect(invokedPaths).toHaveLength(0);
  });

  it('skips https:// URLs', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: 'https://example.com/photo.png' }]);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('https://example.com/photo.png');
    expect(invokedPaths).toHaveLength(0);
  });

  it('skips http:// URLs', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: 'http://example.com/photo.png' }]);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('http://example.com/photo.png');
    expect(invokedPaths).toHaveLength(0);
  });

  it('skips file:// URLs', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: 'file:///Users/demo/photo.png' }]);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('file:///Users/demo/photo.png');
    expect(invokedPaths).toHaveLength(0);
  });

  // Regression: when a Markdown file references an image by its POSIX absolute
  // path (`![主体关系图](/Users/.../图件/主体关系图.png)`), the resolver must
  // hand that exact path to the media command. Previously the absolute path was
  // joined with the markdown directory, producing
  // `/Users/.../note.md/Users/.../主体关系图.png` which pointed nowhere — the
  // editor classified the load failure as `decode-failed`.
  it('resolves POSIX absolute image paths without joining the markdown directory', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{
      src: '/Users/demo/docs/figures/主体关系图.png',
      alt: '主体关系图',
    }]);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(invokedPaths).toContain('/Users/demo/docs/figures/主体关系图.png');
    const src = container.querySelector('img')?.getAttribute('src') ?? '';
    expect(src).toMatch(/^data:image\/png;base64,/);
  });

  it('resolves local WebP via Markdown image syntax (extension-agnostic)', async () => {
    // ISS-178 follow-up: lock down that .webp goes through the same path as
    // .png / .jpg — extension-agnostic.
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: './sample.webp' }]);
    await resolve(container, '/tmp/folia-webp-test/test.md');
    expect(invokedPaths).toContain('/tmp/folia-webp-test/sample.webp');
    expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/webp;base64,ZmFrZQ==');
  });

  it('resolves local WebP via inline HTML <img src> tag', async () => {
    // Markdown允许直接写 HTML 标签。Folia 不应只走 Markdown 解析路径，
    // inline <img> 也需要被 localImageResolver 接管。
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const img = document.createElement('img');
    img.setAttribute('src', './sample.webp');
    container.appendChild(img);
    await resolve(container, '/tmp/folia-webp-test/test.md');
    expect(invokedPaths).toContain('/tmp/folia-webp-test/sample.webp');
    expect(img.getAttribute('src')).toBe('data:image/webp;base64,ZmFrZQ==');
  });

  it('handles multiple images in one container', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([
      { src: './local.webp' },
      { src: 'https://remote.com/img.png' },
      { src: '../parent.gif' },
      { src: 'data:image/svg+xml,<svg></svg>' },
    ]);
    await resolve(container, '/Users/demo/docs/sub/note.md');
    const imgs = container.querySelectorAll('img');
    expect(imgs[0].getAttribute('src')).toBe('data:image/webp;base64,ZmFrZQ==');
    expect(imgs[1].getAttribute('src')).toBe('https://remote.com/img.png');
    expect(imgs[2].getAttribute('src')).toBe('data:image/gif;base64,ZmFrZQ==');
    expect(imgs[3].getAttribute('src')).toBe('data:image/svg+xml,<svg></svg>');
    expect(invokedPaths).toContain('/Users/demo/docs/sub/local.webp');
    expect(invokedPaths).toContain('/Users/demo/docs/parent.gif');
  });

  it('keeps the original src when the media command fails (oversize / missing)', async () => {
    vi.resetModules();
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: vi.fn(async () => {
        throw new Error('media file exceeds the 20971520-byte limit');
      }),
    }));
    const { resolveLocalImages: resolve } = await import('./localImageResolver');
    const container = createContainerWithImages([{ src: './huge.png' }]);
    await resolve(container, '/Users/demo/docs/note.md');
    // 命令失败 → 原样保留（编辑器走占位显示），不得写半截 data URL。
    expect(container.querySelector('img')?.getAttribute('src')).toBe('./huge.png');
  });


  it('reports legacy asset localhost media without a document path', async () => {
    const { resolveLocalImages: resolve, LOCAL_MEDIA_FAILURE_EVENT } = await importFresh();
    const container = document.createElement('div');
    container.innerHTML = '<video src="https://asset.localhost/%2Fcase%2Fclip.mp4"></video>';
    const listener = vi.fn();
    container.addEventListener(LOCAL_MEDIA_FAILURE_EVENT, listener);
    await resolve(container, undefined);
    expect(listener).toHaveBeenCalledOnce();
    expect((listener.mock.calls[0][0] as CustomEvent<string>).detail).toBe('unavailable');
    expect(invokedPaths).toEqual([]);
  });

  it('reports oversized, unavailable and unmigratable media without rewriting the source', async () => {
    vi.resetModules();
    vi.doMock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async (_cmd: string, { path }: { path: string }) => {
      if (path.endsWith('big.mp4')) throw new Error('resource file exceeds the 20971520-byte limit');
      throw new Error('file missing');
    }) }));
    const { resolveLocalImages: resolve, LOCAL_MEDIA_FAILURE_EVENT } = await import('./localImageResolver');
    const original = '<video src="./big.mp4"></video><audio src="./missing.wav"></audio><img src="asset://localhost/relative.png">';
    const container = document.createElement('div');
    container.innerHTML = original;
    const events: string[] = [];
    container.addEventListener(LOCAL_MEDIA_FAILURE_EVENT, (event) => events.push((event as CustomEvent<string>).detail));
    await resolve(container, '/case/note.md');
    expect(container.innerHTML).toBe(original);
    expect(events).toEqual(['oversize']);
    await resolve(container, '/case/note.md');
    expect(events.filter((event) => event === 'oversize')).toHaveLength(2);
  });

  it('short-circuits within the negative-cache TTL and retries after expiry', async () => {
    // 负缓存语义：命令失败 → 30s TTL 窗口内直接短路（编辑器高频 sanitize
    // 下一个 404 图不反复空 invoke）；TTL 过期 → 重新 invoke，给临时性
    // 错误（文件被占用、上次超限后已缩小）恢复机会。成功结果仍进
    // dataUrlCache 永久缓存，与负缓存互不污染。
    vi.useFakeTimers();
    try {
      vi.resetModules();
      let failNext = true;
      vi.doMock('@tauri-apps/api/core', () => ({
        invoke: vi.fn(async (_cmd: string, args: { path: string }) => {
          invokedPaths.push(args.path);
          if (failNext) throw new Error('media file exceeds the 20971520-byte limit');
          return 'data:image/png;base64,ZmFrZQ==';
        }),
      }));
      const { resolveLocalImages: resolve } = await import('./localImageResolver');
      const container = createContainerWithImages([{ src: './shrink.png' }]);
      const docPath = '/Users/demo/docs/note.md';

      await resolve(container, docPath);
      expect(container.querySelector('img')?.getAttribute('src')).toBe('./shrink.png');
      expect(invokedPaths).toEqual(['/Users/demo/docs/shrink.png']);

      // TTL 窗口内：短路返回 null，不再 invoke。
      await resolve(container, docPath);
      expect(invokedPaths).toHaveLength(1);
      expect(container.querySelector('img')?.getAttribute('src')).toBe('./shrink.png');

      // TTL 过期：重新 invoke，命令成功 → 写入成功缓存。
      vi.advanceTimersByTime(30_001);
      failNext = false;
      await resolve(container, docPath);
      expect(invokedPaths).toEqual(['/Users/demo/docs/shrink.png', '/Users/demo/docs/shrink.png']);
      expect(container.querySelector('img')?.getAttribute('src')).toBe('data:image/png;base64,ZmFrZQ==');

      // 成功结果已缓存 → 不再 invoke（负缓存条目已被成功结果清除）。
      await resolve(container, docPath);
      expect(invokedPaths).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps original src for <source> with unsupported media extension', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const video = document.createElement('video');
    const source = document.createElement('source');
    source.setAttribute('src', './clip.xyz');
    video.appendChild(source);
    container.appendChild(video);
    await resolve(container, '/Users/demo/docs/note.md');
    // 命令被调用但白名单拒绝 → 保留原 src（与 Rust 端 Err 行为一致）。
    expect(invokedPaths).toContain('/Users/demo/docs/clip.xyz');
    expect(container.querySelector('source')?.getAttribute('src')).toBe('./clip.xyz');
  });

  it('resolves <video poster> relative paths', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const video = document.createElement('video');
    video.setAttribute('poster', './cover.jpg');
    container.appendChild(video);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(invokedPaths).toContain('/Users/demo/docs/cover.jpg');
    expect(container.querySelector('video')?.getAttribute('poster')).toMatch(/^data:image\/jpeg;base64,/);
  });

  it('resolves <img srcset> candidates while preserving descriptors', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const img = document.createElement('img');
    img.setAttribute('srcset', './a.webp 1x, ./b.webp 2x, https://cdn.example/c.webp 3x');
    container.appendChild(img);
    await resolve(container, '/Users/demo/docs/note.md');
    const srcset = container.querySelector('img')?.getAttribute('srcset') ?? '';
    expect(invokedPaths).toContain('/Users/demo/docs/a.webp');
    expect(invokedPaths).toContain('/Users/demo/docs/b.webp');
    expect(srcset).toContain('1x');
    expect(srcset).toContain('2x');
    // External URL inside srcset is left untouched.
    expect(srcset).toContain('https://cdn.example/c.webp');
    expect(srcset).toContain('3x');
  });

  it('resolves CSS background-image url() in inline styles', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const el = document.createElement('div');
    el.setAttribute('style', "background-image: url('./bg.png'); color: red");
    container.appendChild(el);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(invokedPaths).toContain('/Users/demo/docs/bg.png');
    const style = container.querySelector('div')?.getAttribute('style') ?? '';
    expect(style).toContain('data:image/png;base64,ZmFrZQ==');
    // Unrelated CSS declarations are preserved.
    expect(style).toContain('color: red');
  });

  it('resolves CSS url() inside <style> blocks', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const style = document.createElement('style');
    style.textContent =
      '.hero { background: url("./hero.jpg") center; } .keep { background: url("https://x/y.png"); }';
    container.appendChild(style);
    await resolve(container, '/Users/demo/docs/note.md');
    expect(invokedPaths).toContain('/Users/demo/docs/hero.jpg');
    const text = container.querySelector('style')?.textContent ?? '';
    expect(text).toContain('data:image/jpeg;base64,ZmFrZQ==');
    // External URL left untouched.
    expect(text).toContain('https://x/y.png');
  });

  it('keeps original src for sensitive path traversal while resolving normal refs', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([{ src: '../../../etc/passwd' }, { src: './ok.png' }]);
    await resolve(container, '/Users/demo/decks/case.html');
    const imgs = container.querySelectorAll('img');
    // Sensitive traversal refused → original src preserved.
    expect(imgs[0].getAttribute('src')).toBe('../../../etc/passwd');
    // Normal sibling reference resolved.
    expect(invokedPaths).toContain('/Users/demo/decks/ok.png');
    expect(imgs[1].getAttribute('src')).toBe('data:image/png;base64,ZmFrZQ==');
  });

  it('does not overwrite a newer document image when an older disk read finishes late', async () => {
    const completions = new Map<string, (value: string) => void>();
    const { resolveLocalImages: resolve } = await importFresh((path) =>
      new Promise<string>((finish) => completions.set(path, finish)),
    );
    const container = createContainerWithImages([{ src: './photo.png' }]);
    const img = container.querySelector('img')!;
    const oldPass = resolve(container, '/case/old/note.md');
    const newPass = resolve(container, '/case/new/note.md');

    // Same relative destination and DOM node, but a different document path.
    completions.get('/case/old/photo.png')!('data:image/png;base64,b2xk');
    await oldPass;
    expect(img.getAttribute('src')).toBe('./photo.png');
    completions.get('/case/new/photo.png')!('data:image/png;base64,bmV3');
    await newPass;
    expect(img.getAttribute('src')).toBe('data:image/png;base64,bmV3');
  });

  it('does not overwrite a changed source while the original file is still being read', async () => {
    let finish!: (url: string) => void;
    const { resolveLocalImages: resolve } = await importFresh(() =>
      new Promise<string>((complete) => { finish = complete; }),
    );
    const container = createContainerWithImages([{ src: './before.png' }]);
    const image = container.querySelector('img')!;
    const pass = resolve(container, '/case/note.md');
    image.setAttribute('src', './after.png');
    finish('data:image/png;base64,b2xk');
    await pass;
    expect(image.getAttribute('src')).toBe('./after.png');
  });

  it('limits simultaneous native media reads while still resolving every image', async () => {
    let active = 0;
    let maxActive = 0;
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await Promise.resolve();
        return mockReadMediaAsDataUrl(path);
      } finally {
        active--;
      }
    });
    const container = createContainerWithImages(Array.from({ length: 12 }, (_, i) => ({ src: `./image-${i}.png` })));
    await resolve(container, '/case/note.md');
    expect(maxActive).toBeLessThanOrEqual(4);
    expect(invokedPaths).toHaveLength(12);
    expect([...container.querySelectorAll('img')].every((img) =>
      img.getAttribute('src')?.startsWith('data:image/png;base64,'))).toBe(true);
  });

  it('shares four slots across mixed media, cancels obsolete consumers and reports oversize', async () => {
    vi.resetModules();
    const calls: Array<{ command: string; path: string; mediaOnly?: boolean }> = [];
    const complete: Array<() => void> = [];
    let active = 0;
    let maximum = 0;
    const audio = readFileSync('src/services/__fixtures__/media-241/silence.wav');
    const video = readFileSync('src/services/__fixtures__/media-241/clip.mp4');
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: vi.fn(async (command: string, args: { path: string; mediaOnly?: boolean }) => {
        calls.push({ command, ...args });
        active++;
        maximum = Math.max(maximum, active);
        try {
          if (args.path.includes('/block-')) await new Promise<void>((finish) => complete.push(finish));
          if (args.path.endsWith('/big.mp4')) throw new Error('resource file too large: 20971521 bytes exceeds 20971520 byte limit');
          if (command === 'read_media_as_data_url') return 'data:image/png;base64,ZmFrZQ==';
          return args.path.endsWith('.wav') ? audio : video;
        } finally { active--; }
      }),
    }));
    const { resolveLocalImages, LOCAL_MEDIA_FAILURE_EVENT } = await import('./localImageResolver');
    const old = document.createElement('div');
    old.innerHTML = '<img src="./block-0.png"><img src="./block-1.png"><video src="./block-2.mp4"></video><audio src="./block-3.wav"></audio><video src="./obsolete.mp4"></video><audio src="./shared.wav"></audio>';
    const live = document.createElement('div');
    live.innerHTML = '<audio src="./shared.wav"></audio><video src="./big.mp4"></video>';
    document.body.append(old, live);
    const events: string[] = [];
    live.addEventListener(LOCAL_MEDIA_FAILURE_EVENT, (event) => events.push((event as CustomEvent<string>).detail));
    try {
      const first = resolveLocalImages(old, '/case/doc.md');
      const second = resolveLocalImages(live, '/case/doc.md');
      expect(complete).toHaveLength(4);
      old.remove();
      complete.forEach((finish) => finish());
      await Promise.all([first, second]);
      expect(maximum).toBe(4);
      expect(calls.some(({ path }) => path.endsWith('/obsolete.mp4'))).toBe(false);
      expect(calls.filter(({ path }) => path.endsWith('/shared.wav'))).toEqual([
        { command: 'read_presentation_resource', path: '/case/shared.wav', mediaOnly: true },
      ]);
      expect(live.querySelector('audio')?.getAttribute('src')).toBe(`data:audio/wav;base64,${audio.toString('base64')}`);
      expect(live.querySelector('video')?.getAttribute('src')).toBe('./big.mp4');
      expect(events).toEqual(['oversize']);
      await resolveLocalImages(live, '/case/doc.md');
      expect(events).toEqual(['oversize', 'oversize']);
      expect(calls.filter(({ path }) => path.endsWith('/big.mp4'))).toHaveLength(1);
    } finally { old.remove(); live.remove(); }
  });

  it('keeps previously resolved data-URL srcset intact on subsequent passes', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const img = document.createElement('img');
    img.setAttribute('srcset', './a.webp 1x, ./b.webp 2x');
    container.appendChild(img);
    await resolve(container, '/case/note.md');
    const srcset = img.getAttribute('srcset');
    expect(srcset).toBe('data:image/webp;base64,ZmFrZQ== 1x, data:image/webp;base64,ZmFrZQ== 2x');
    await resolve(container, '/case/note.md');
    expect(img.getAttribute('srcset')).toBe(srcset);
    expect(invokedPaths).toHaveLength(2);
  });

  it('keeps data URLs with no descriptor and resolves a following local srcset candidate', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = document.createElement('div');
    const image = document.createElement('img');
    image.setAttribute('srcset', 'data:image/png;base64,Zm9v, ./b.webp 2x');
    container.appendChild(image);
    await resolve(container, '/case/note.md');
    expect(image.getAttribute('srcset')).toBe('data:image/png;base64,Zm9v, data:image/webp;base64,ZmFrZQ== 2x');
    expect(invokedPaths).toEqual(['/case/b.webp']);
  });

  it('does not overwrite newer srcset, style attributes or style blocks', async () => {
    const completions = new Map<string, (value: string) => void>();
    const { resolveLocalImages: resolve } = await importFresh((path) =>
      new Promise<string>((finish) => completions.set(path, finish)),
    );
    const container = document.createElement('div');
    const image = document.createElement('img');
    image.setAttribute('srcset', './old-set.png 1x');
    const div = document.createElement('div');
    div.setAttribute('style', 'background: url(./old-attr.png)');
    const style = document.createElement('style');
    style.textContent = '.bg { background: url(./old-block.png) }';
    container.append(image, div, style);
    const pass = resolve(container, '/case/note.md');
    image.setAttribute('srcset', './new-set.png 1x');
    div.setAttribute('style', 'background: url(./new-attr.png)');
    style.textContent = '.bg { background: url(./new-block.png) }';
    for (const finish of completions.values()) finish('data:image/png;base64,b2xk');
    await pass;
    expect(image.getAttribute('srcset')).toBe('./new-set.png 1x');
    expect(div.getAttribute('style')).toBe('background: url(./new-attr.png)');
    expect(style.textContent).toBe('.bg { background: url(./new-block.png) }');
  });

  it('invalidates pending results when the container switches to a document without a file path', async () => {
    let finish!: (url: string) => void;
    const { resolveLocalImages: resolve } = await importFresh(() =>
      new Promise<string>((complete) => { finish = complete; }),
    );
    const container = createContainerWithImages([{ src: './photo.png' }]);
    const pass = resolve(container, '/case/note.md');
    await resolve(container, undefined);
    finish('data:image/png;base64,b2xk');
    await pass;
    expect(container.querySelector('img')?.getAttribute('src')).toBe('./photo.png');
  });

  it('skips obsolete queued images when switching ordinary documents', async () => {
    const reads: string[] = [];
    const complete: Array<() => void> = [];
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      reads.push(path);
      if (path.includes('/old/') && complete.length < 4) {
        await new Promise<void>((finish) => complete.push(finish));
      }
      return mockReadMediaAsDataUrl(path);
    });
    const container = createContainerWithImages(Array.from({ length: 12 }, (_, i) => ({ src: `./img-${i}.png` })));
    const old = resolve(container, '/case/old/doc.md');
    expect(complete).toHaveLength(4);
    container.innerHTML = '<img src="./current.png">';
    const current = resolve(container, '/case/new/doc.md');
    complete.forEach((finish) => finish());
    await Promise.all([old, current]);
    expect(reads.indexOf('/case/new/current.png')).toBeLessThanOrEqual(4);
    expect(reads).toHaveLength(5);
    expect(container.querySelector('img')?.getAttribute('src')).toContain('data:image/png');
  });

  it('retains a queued shared path for a valid consumer and skips changed attributes', async () => {
    const reads: string[] = [];
    const complete: Array<() => void> = [];
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      reads.push(path);
      if (path.includes('/block-')) await new Promise<void>((finish) => complete.push(finish));
      return mockReadMediaAsDataUrl(path);
    });
    const first = createContainerWithImages([
      ...Array.from({ length: 4 }, (_, i) => ({ src: `./block-${i}.png` })),
      { src: './shared.png' }, { src: './changed.png' },
    ]);
    const second = createContainerWithImages([{ src: './shared.png' }]);
    const a = resolve(first, '/case/doc.md');
    const b = resolve(second, '/case/doc.md');
    first.querySelectorAll('img')[4].remove();
    first.querySelectorAll('img')[4].setAttribute('src', './replacement.png');
    complete.forEach((finish) => finish());
    await Promise.all([a, b]);
    expect(reads.filter((path) => path.endsWith('/shared.png'))).toHaveLength(1);
    expect(reads.some((path) => path.endsWith('/changed.png'))).toBe(false);
    expect(second.querySelector('img')?.getAttribute('src')).toContain('data:image/png');
    expect(first.querySelectorAll('img')[4].getAttribute('src')).toBe('./replacement.png');
  });

  it('skips queued consumers from an unmounted pane and preserves a shared live consumer', async () => {
    const reads: string[] = [];
    const complete: Array<() => void> = [];
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      reads.push(path);
      if (path.includes('/block-')) await new Promise<void>((finish) => complete.push(finish));
      return mockReadMediaAsDataUrl(path);
    });
    const old = createContainerWithImages([
      ...Array.from({ length: 4 }, (_, index) => ({ src: './block-' + index + '.png' })),
      { src: './obsolete.png' }, { src: './shared.png' },
    ]);
    const live = createContainerWithImages([{ src: './shared.png' }, { src: './current.png' }]);
    document.body.append(old, live);
    try {
      const a = resolve(old, '/case/pane.md');
      const b = resolve(live, '/case/pane.md');
      expect(complete).toHaveLength(4);
      old.remove();
      complete.forEach((finish) => finish());
      await Promise.all([a, b]);
      expect(reads.some((path) => path.endsWith('/obsolete.png'))).toBe(false);
      expect(reads.filter((path) => path.endsWith('/shared.png'))).toHaveLength(1);
      expect([...live.querySelectorAll('img')].every((image) => image.getAttribute('src')?.startsWith('data:image/png'))).toBe(true);
    } finally {
      old.remove();
      live.remove();
    }
  });

  it('does not negative-cache canceled queued reads and releases slots after failures', async () => {
    const reads: string[] = [];
    const complete: Array<() => void> = [];
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      reads.push(path);
      if (path.includes('/block-')) {
        await new Promise<void>((finish) => complete.push(finish));
        throw new Error('synthetic failure');
      }
      return mockReadMediaAsDataUrl(path);
    });
    const old = createContainerWithImages([
      ...Array.from({ length: 4 }, (_, i) => ({ src: `./block-${i}.png` })),
      { src: './retry.png' },
    ]);
    const first = resolve(old, '/case/doc.md');
    old.querySelectorAll('img')[4].remove();
    complete.forEach((finish) => finish());
    await first;
    expect(reads).toHaveLength(4);
    const current = createContainerWithImages([{ src: './retry.png' }]);
    await resolve(current, '/case/doc.md');
    expect(reads.filter((path) => path.endsWith('/retry.png'))).toHaveLength(1);
    expect(current.querySelector('img')?.getAttribute('src')).toContain('data:image/png');
  });

  it('skips queued srcset and CSS reads when their source changes', async () => {
    const reads: string[] = [];
    const complete: Array<() => void> = [];
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      reads.push(path);
      if (path.includes('/block-')) await new Promise<void>((finish) => complete.push(finish));
      return mockReadMediaAsDataUrl(path);
    });
    const container = createContainerWithImages(Array.from({ length: 4 }, (_, i) => ({ src: `./block-${i}.png` })));
    const image = document.createElement('img');
    image.setAttribute('srcset', './set.png 1x');
    const div = document.createElement('div');
    div.setAttribute('style', 'background: url(./inline.png)');
    const style = document.createElement('style');
    style.textContent = '.x { background: url(./block.png) }';
    container.append(image, div, style);
    const pass = resolve(container, '/case/doc.md');
    image.setAttribute('srcset', './new.png 1x');
    div.setAttribute('style', 'color: red');
    style.textContent = '.x { color: red }';
    complete.forEach((finish) => finish());
    await pass;
    expect(reads).toHaveLength(4);
    expect(image.getAttribute('srcset')).toBe('./new.png 1x');
    expect(div.getAttribute('style')).toBe('color: red');
    expect(style.textContent).toBe('.x { color: red }');
  });

  it('releases native read slots on failure and resolves queued siblings', async () => {
    let active = 0;
    let maxActive = 0;
    const { resolveLocalImages: resolve } = await importFresh(async (path) => {
      active++;
      maxActive = Math.max(maxActive, active);
      try {
        await Promise.resolve();
        if (path.endsWith('/bad.png')) throw new Error('missing');
        return mockReadMediaAsDataUrl(path);
      } finally {
        active--;
      }
    });
    const container = createContainerWithImages([
      { src: './bad.png' },
      ...Array.from({ length: 9 }, (_, i) => ({ src: `./ok-${i}.png` })),
    ]);
    await resolve(container, '/case/note.md');
    const imgs = [...container.querySelectorAll('img')];
    expect(imgs[0].getAttribute('src')).toBe('./bad.png');
    expect(imgs.slice(1).every((img) => img.getAttribute('src')?.startsWith('data:image/png;base64,'))).toBe(true);
    expect(invokedPaths).toHaveLength(9);
    expect(maxActive).toBeLessThanOrEqual(4);
  });

  it('evicts least-recently-used media within the byte budget, including replacement cost', async () => {
    const { MediaDataUrlCache } = await importFresh();
    const cache = new MediaDataUrlCache(18, 4);
    cache.set('a', 'aaaa'); // 10 bytes
    cache.set('b', 'bbb'); // 8 bytes
    expect(cache.get('a')).toBe('aaaa'); // a becomes most-recently used
    cache.set('c', 'cc'); // 6 bytes, evict b only
    expect(cache.get('b')).toBeUndefined();
    expect(cache.get('a')).toBe('aaaa');
    expect(cache.get('c')).toBe('cc');

    cache.set('a', 'a'); // replacement frees its old 10-byte cost
    cache.set('d', 'ddd'); // 8 bytes: all three entries fit
    expect(cache.get('a')).toBe('a');
    expect(cache.get('c')).toBe('cc');
    expect(cache.get('d')).toBe('ddd');
    cache.set('too-large', '0123456789');
    expect(cache.get('too-large')).toBeUndefined();
    expect(cache.get('d')).toBe('ddd'); // oversized item doesn't flush cache
  });

  it('also limits media cache entry count for small strings', async () => {
    const { MediaDataUrlCache } = await importFresh();
    const cache = new MediaDataUrlCache(1000, 2);
    cache.set('first', 'small');
    cache.set('second', 'small');
    cache.set('third', 'small');
    expect(cache.get('first')).toBeUndefined();
    expect(cache.get('second')).toBe('small');
    expect(cache.get('third')).toBe('small');
  });

  it('caches repeated paths — the media command runs once per unique path (input 高频路径)', async () => {
    const { resolveLocalImages: resolve } = await importFresh();
    const container = createContainerWithImages([
      { src: './same.png' },
      { src: './same.png' },
    ]);
    await resolve(container, '/Users/demo/docs/note.md');
    await resolve(container, '/Users/demo/docs/note.md');
    const sameCalls = invokedPaths.filter((p) => p === '/Users/demo/docs/same.png');
    expect(sameCalls).toHaveLength(1);
    // 两张 img 都拿到 data URL
    const imgs = container.querySelectorAll('img');
    expect(imgs[0].getAttribute('src')).toBe('data:image/png;base64,ZmFrZQ==');
    expect(imgs[1].getAttribute('src')).toBe('data:image/png;base64,ZmFrZQ==');
  });
});
