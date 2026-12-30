// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { webcrypto } from 'node:crypto';
import { isAlreadyNotifiedFileError, matchesDiskVersion, openPath, saveFile, saveFileAs } from './fileService';
import { createEmptyFile } from '../types/document';
import type { OpenedFile } from '../types/document';

const tauriCoreMock = vi.hoisted(() => ({
  invoke: vi.fn(),
}));

const tauriFsMock = vi.hoisted(() => ({
  readTextFile: vi.fn(),
  readFile: vi.fn(),
  writeTextFile: vi.fn(),
}));

vi.mock('@tauri-apps/api/core', () => tauriCoreMock);

vi.mock('@tauri-apps/plugin-fs', () => tauriFsMock);

// 与 src-tauri/src/lib.rs 中 read_opened_document_bytes 的超限错误文案保持一致；
// 前端 fileService 用 OVERSIZED_FILE_PATTERN 匹配该串以决定是否弹原生提示。
// 修改 Rust 端文案时必须同步更新本常量与下面的匹配断言（ISS-159 契约守卫）。
const BACKEND_OVERSIZED_FILE_ERROR =
  'file too large: 12345678 bytes exceeds the 10485760 byte limit';

const dialogMock = vi.hoisted(() => ({
  message: vi.fn().mockResolvedValue(undefined),
  open: vi.fn(),
  save: vi.fn(),
}));

const settingsMock = vi.hoisted(() => ({
  getSettings: vi.fn(() => ({ locale: 'zh-CN' })),
}));

const i18nMock = vi.hoisted(() => ({
  translate: vi.fn((_locale: unknown, key: unknown) => `__tr:${String(key)}`),
}));

vi.mock('@tauri-apps/plugin-dialog', () => dialogMock);
vi.mock('./settingsService', () => settingsMock);
vi.mock('./i18n', () => i18nMock);

function bytesOf(value: string): number[] {
  return Array.from(new TextEncoder().encode(value));
}

// 后端 read_opened_document 现以 tauri::ipc::Response 返回原始字节，
// 前端 invoke 拿到的是 ArrayBuffer（ISS-159）。
function arrayBufferOf(value: string): ArrayBuffer {
  return new TextEncoder().encode(value).buffer;
}

describe('fileService', () => {
  afterEach(() => {
    delete (window as typeof window & { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it('reads desktop-opened Markdown paths through the backend in Tauri runtime', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    tauriCoreMock.invoke.mockResolvedValue(arrayBufferOf('# 双击打开\n正文'));
    tauriFsMock.readTextFile.mockRejectedValue(new Error('frontend fs scope denied'));

    const opened = await openPath('/Users/demo/双击打开.md', 'UTF-8');

    expect(tauriCoreMock.invoke).toHaveBeenCalledWith('read_opened_document', {
      path: '/Users/demo/双击打开.md',
    });
    expect(tauriFsMock.readTextFile).not.toHaveBeenCalled();
    expect(opened).toEqual({
      path: '/Users/demo/双击打开.md',
      name: '双击打开.md',
      content: '# 双击打开\n正文',
      dirty: false,
      lastSavedContent: '# 双击打开\n正文',
      diskBaseline: 'utf8',
      fileType: 'markdown',
    });
  });

  it('still decodes legacy number-array responses for robustness', async () => {
    // 后端现已返回 ArrayBuffer；这里防御性地覆盖 number[] 旧形态仍能正确解码（ISS-159）。
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    tauriCoreMock.invoke.mockResolvedValue(bytesOf('# legacy\n正文'));

    const opened = await openPath('/Users/demo/legacy.md', 'UTF-8');

    expect(opened.content).toBe('# legacy\n正文');
  });

  it('normalizes image destinations containing spaces when loading Markdown (ISS-194)', async () => {
    // Lute 按 CommonMark 拒绝把目标含未转义空格的 `![…](…)` 解析为图片，
    // 读盘装载层必须归一化（空格 → %20），否则插图整段按普通文本渲染。
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    const raw = '# 转录\n\n![PPT 幻灯片 1](./260815 Agent + Skill：法律工作的AI变革-杨卫薪律师_slides/slide_001.webp)\n';
    tauriCoreMock.invoke.mockResolvedValue(arrayBufferOf(raw));

    const opened = await openPath('/Users/demo/转录.md', 'UTF-8');

    expect(opened.content).toBe(
      '# 转录\n\n![PPT 幻灯片 1](./260815%20Agent%20+%20Skill：法律工作的AI变革-杨卫薪律师_slides/slide_001.webp)\n',
    );
    // lastSavedContent 与 content 同步取归一化结果：打开即干净，不误标 dirty。
    expect(opened.lastSavedContent).toBe(opened.content);
    expect(opened.dirty).toBe(false);
  });

  it('leaves HTML documents untouched by the image path normalizer', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    const raw = '<p>![not markdown](./a b.png)</p>';
    tauriCoreMock.invoke.mockResolvedValue(arrayBufferOf(raw));

    const opened = await openPath('/Users/demo/演示.html', 'UTF-8');

    expect(opened.fileType).toBe('html');
    expect(opened.content).toBe(raw);
    expect(opened.lastSavedContent).toBe(raw);
  });

  it('keeps browser/test fallback on the filesystem plugin outside Tauri runtime', async () => {
    tauriFsMock.readTextFile.mockResolvedValue('# 手动打开');

    const opened = await openPath('/tmp/manual.md', 'UTF-8');

    expect(tauriCoreMock.invoke).not.toHaveBeenCalled();
    expect(tauriFsMock.readTextFile).toHaveBeenCalledWith('/tmp/manual.md');
    expect(opened.content).toBe('# 手动打开');
  });

  it('saves existing Markdown files through the backend in Tauri runtime', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', {
      configurable: true,
      value: {},
    });
    tauriCoreMock.invoke.mockResolvedValue(undefined);
    tauriFsMock.writeTextFile.mockRejectedValue(new Error('frontend fs scope denied'));
    const file: OpenedFile = {
      path: '/Users/demo/双击打开.md',
      name: '双击打开.md',
      content: '# 修改后',
      dirty: true,
      lastSavedContent: '# 修改前',
      fileType: 'markdown',
    };

    const saved = await saveFile(file);

    expect(tauriCoreMock.invoke).toHaveBeenCalledWith('write_opened_document', {
      path: '/Users/demo/双击打开.md',
      content: '# 修改后',
    });
    expect(tauriFsMock.writeTextFile).not.toHaveBeenCalled();
    expect(saved.dirty).toBe(false);
    expect(saved.lastSavedContent).toBe('# 修改后');
  });

  for (const save of [saveFile, saveFileAs]) {
    it(`${save.name} 选好路径才准备图片，正文只写一次且与保存基线相同`, async () => {
      Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
      const file = { ...createEmptyFile(), path: save === saveFile ? '' : '/tmp/原稿.md', dirty: true, content: '![](blob:tmp)' };
      const content = '![](./新稿.assets/图.png)';
      const prepare = vi.fn().mockResolvedValue(content);
      dialogMock.save.mockResolvedValueOnce('/tmp/新稿.md');
      tauriCoreMock.invoke.mockResolvedValue(undefined);
      const saved = await save(file, prepare);
      expect(prepare).toHaveBeenCalledWith('/tmp/新稿.md', file.content);
      expect(tauriCoreMock.invoke).toHaveBeenCalledTimes(1);
      expect(tauriCoreMock.invoke).toHaveBeenCalledWith('write_opened_document', { path: '/tmp/新稿.md', content });
      expect(saved).toMatchObject({ path: '/tmp/新稿.md', name: '新稿.md', dirty: false, content, lastSavedContent: content });
      expect(file.content).toBe('![](blob:tmp)');
    });
  }

  it('异目录保存恢复副本时换算原图路径，保留本次落盘的新图路径', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const file = {
      ...createEmptyFile(), resourceBasePath: '/case/original.md', dirty: true,
      content: '![原图](./old.png) ![新图](blob:tmp)',
    };
    dialogMock.save.mockResolvedValueOnce('/out/copy.md');
    tauriCoreMock.invoke.mockResolvedValue(undefined);
    const saved = await saveFile(file, async (path, source) => {
      expect(path).toBe('/out/copy.md');
      expect(source).toBe('![原图](../case/./old.png) ![新图](blob:tmp)');
      return source.replace('blob:tmp', './copy.assets/new.png');
    });
    const content = '![原图](../case/./old.png) ![新图](./copy.assets/new.png)';
    expect(tauriCoreMock.invoke).toHaveBeenCalledWith('write_opened_document', { path: '/out/copy.md', content });
    expect(saved).toMatchObject({ path: '/out/copy.md', dirty: false, content, lastSavedContent: content });
    expect(saved.resourceBasePath).toBeUndefined();
    expect(file.resourceBasePath).toBe('/case/original.md');
    expect(file.content).toBe('![原图](./old.png) ![新图](blob:tmp)');
  });

  it('恢复副本的样式地址无法换算时，保留原始副本且不写图片或正文', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const file = {
      ...createEmptyFile(), resourceBasePath: '/case/original.md', dirty: true,
      content: '<style>.bg{background:url(./证据\\ 照片.png)}</style>',
    };
    const prepare = vi.fn();
    dialogMock.save.mockResolvedValueOnce('/out/copy.md');
    await expect(saveFile(file, prepare)).rejects.toThrow(/CSS.*原目录/);
    expect(prepare).not.toHaveBeenCalled();
    expect(tauriCoreMock.invoke).not.toHaveBeenCalled();
    expect(file).toMatchObject({ dirty: true, path: '', resourceBasePath: '/case/original.md' });
  });

  it('取消有原路径的另存为时不准备图片、不写回原稿', async () => {
    const file = { ...createEmptyFile(), path: '/tmp/原稿.md', dirty: true };
    const prepare = vi.fn();
    dialogMock.save.mockResolvedValueOnce(null);
    expect(await saveFileAs(file, prepare)).toBe(file);
    expect(prepare).not.toHaveBeenCalled();
    expect(tauriCoreMock.invoke).not.toHaveBeenCalled();
    expect(tauriFsMock.writeTextFile).not.toHaveBeenCalled();
  });

  it('图片准备失败不写入临时地址', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const file = { ...createEmptyFile(), path: '/tmp/原稿.md', dirty: true, content: '![](blob:tmp)' };
    const prepare = vi.fn().mockRejectedValue(new Error('图片未写入'));
    await expect(saveFile(file, prepare)).rejects.toThrow('图片未写入');
    expect(tauriCoreMock.invoke).not.toHaveBeenCalled();
    expect(file.dirty).toBe(true);
  });

  it.each([
    ['UTF-8', [0xd6, 0xd0, 0xce, 0xc4]],
    ['GBK', [0x81]],
    ['GB18030', [0x95, 0x32, 0x82]],
  ] as const)('rejects undecodable %s text rather than returning replacement characters', async (encoding, raw) => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    tauriCoreMock.invoke.mockResolvedValueOnce(Uint8Array.from(raw));
    const error = await openPath('/synthetic/编码.md', encoding).catch((reason) => reason);
    expect(error).toMatchObject({ name: 'InvalidDocumentEncodingError', encoding });
    expect(isAlreadyNotifiedFileError(error)).toBe(true);
    expect(dialogMock.message).toHaveBeenCalledWith('__tr:openFileInvalidEncodingMessage', { title: '编码.md', kind: 'warning' });
    expect(tauriCoreMock.invoke).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['UTF-8', '合法替换字符：�', bytesOf('合法替换字符：�')],
    ['GBK', '中文', [214, 208, 206, 196]],
    ['GB18030', '中文𠀀', [214, 208, 206, 196, 149, 50, 130, 54]],
  ] as const)('keeps valid %s content and can save it normally', async (encoding, content, raw) => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    vi.stubGlobal('crypto', webcrypto);
    tauriCoreMock.invoke.mockResolvedValueOnce(Uint8Array.from(raw)).mockResolvedValueOnce(undefined);
    const file = await openPath('/synthetic/编码.md', encoding);
    expect(file.content).toBe(content);
    expect(dialogMock.message).not.toHaveBeenCalled();
    const saved = await saveFile({ ...file, content: content + '修改', dirty: true });
    expect(saved.content).toBe(content + '修改');
    expect(tauriCoreMock.invoke).toHaveBeenLastCalledWith('write_opened_document', { path: '/synthetic/编码.md', content: content + '修改' });
  });

  it('打开时记录原件字节，转码后的相同正文不能冒充原始版本', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    vi.stubGlobal('crypto', webcrypto);
    const raw = Uint8Array.from([0xd6, 0xd0, 0xce, 0xc4]); // GBK 的“中文”
    tauriCoreMock.invoke.mockResolvedValueOnce(raw).mockResolvedValueOnce(raw).mockResolvedValueOnce(arrayBufferOf('中文'));
    const file = await openPath('/synthetic/编码.md', 'GBK');
    expect(file.content).toBe('中文');
    expect(file.diskBaseline).toMatch(/^sha256:[a-f0-9]{64}$/);
    expect(await matchesDiskVersion(file)).toBe(true);
    expect(await matchesDiskVersion(file)).toBe(false);
  });

  it('无法记录非标准字节的摘要时仍可阅读，不允许静默写回', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    vi.stubGlobal('crypto', {});
    tauriCoreMock.invoke.mockResolvedValueOnce(arrayBufferOf('\uFEFF原文'));
    const file = await openPath('/synthetic/带标记.md');
    expect(file.content).toBe('原文');
    expect(await matchesDiskVersion(file)).toBe(false);
    expect(tauriCoreMock.invoke).toHaveBeenCalledTimes(1);
  });

  it('回执核对逐字节区分 BOM、同长度修改及装载后等价的图片地址', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    const file = { path: '/synthetic/原稿.md', content: '甲 ![图](./x%20y.png)', diskBaseline: 'utf8' as const };
    for (const text of [file.content, '\uFEFF' + file.content, file.content.replace('甲', '乙'), file.content.replace('%20', ' ')]) {
      tauriCoreMock.invoke.mockResolvedValueOnce(arrayBufferOf(text));
      expect(await matchesDiskVersion(file)).toBe(text === file.content);
    }
  });

  it('同路径的两个保存按请求顺序准备并写入，不同路径可同时保存', async () => {
    const target = { ...createEmptyFile(), path: '/tmp/并发.md', content: '初稿' };
    const events: string[] = [];
    let release!: (content: string) => void;
    const ready = new Promise<string>((resolve) => { release = resolve; });
    tauriFsMock.writeTextFile.mockImplementation(async (_path, content: string) => { events.push(content); });
    const first = saveFile(target, async () => { events.push('处理图片'); return ready; });
    const second = saveFile({ ...target, content: '定稿' });
    await saveFile({ ...target, path: '/tmp/另案.md', content: '另案' });
    const before = [...events];
    release('初稿');
    await Promise.all([first, second]);
    expect(before).toEqual(['处理图片', '另案']);
    expect(events).toEqual(['处理图片', '另案', '初稿', '定稿']);
  });

  it('前一次写入失败不阻断排队中的重试', async () => {
    const target = { ...createEmptyFile(), path: '/tmp/失败.md', content: '草稿' };
    tauriFsMock.writeTextFile.mockRejectedValueOnce(new Error('磁盘满')).mockResolvedValueOnce(undefined);
    const results = await Promise.allSettled([saveFile(target), saveFile(target)]);
    expect(results.map((r) => r.status)).toEqual(['rejected', 'fulfilled']);
  });

  it('shows a native prompt when the backend rejects an oversized file', async () => {
    // 契约守卫：后端超限错误文案必须被前端 OVERSIZED_FILE_PATTERN 命中（ISS-159）。
    // 修改 lib.rs 文案时同步更新 BACKEND_OVERSIZED_FILE_ERROR，此断言即第一道防线。
    expect(/file too large/i.test(BACKEND_OVERSIZED_FILE_ERROR)).toBe(true);

    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    tauriCoreMock.invoke.mockRejectedValue(new Error(BACKEND_OVERSIZED_FILE_ERROR));

    await expect(openPath('/Users/demo/huge.md', 'UTF-8')).rejects.toThrow(BACKEND_OVERSIZED_FILE_ERROR);

    expect(settingsMock.getSettings).toHaveBeenCalledTimes(1);
    expect(i18nMock.translate).toHaveBeenCalledWith('zh-CN', 'openFileTooLargeMessage');
    expect(dialogMock.message).toHaveBeenCalledTimes(1);
    expect(dialogMock.message).toHaveBeenCalledWith('__tr:openFileTooLargeMessage', {
      title: 'huge.md',
      kind: 'warning',
    });
  });

  it('does not show the oversized prompt for unrelated read errors', async () => {
    Object.defineProperty(window, '__TAURI_INTERNALS__', { configurable: true, value: {} });
    tauriCoreMock.invoke.mockRejectedValue(new Error('failed to read document: permission denied'));

    await expect(openPath('/Users/demo/perm.md', 'UTF-8')).rejects.toThrow();

    expect(dialogMock.message).not.toHaveBeenCalled();
  });
});

// ISS-200 review MAJOR-1:oversized / denied-path 两类错误在 fileService 内
// 已弹原生提示后才 throw,AppLayout 兜底通知必须跳过,否则双重弹窗。
describe('isAlreadyNotifiedFileError (ISS-200 review MAJOR-1)', () => {
  it('oversized / denied-path 错误被识别为已提示(兜底应跳过)', () => {
    expect(isAlreadyNotifiedFileError(new Error('file too large: 12345678 bytes exceeds the 10485760 byte limit'))).toBe(true);
    expect(isAlreadyNotifiedFileError(new Error('path is on the denied roots list: /etc/passwd'))).toBe(true);
  });

  it('其余 IO 错误不误判(兜底应弹提示)', () => {
    expect(isAlreadyNotifiedFileError(new Error('No such file or directory'))).toBe(false);
    expect(isAlreadyNotifiedFileError(new Error('disk full'))).toBe(false);
    expect(isAlreadyNotifiedFileError('文件过大')).toBe(false);
  });
});
