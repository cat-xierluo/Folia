// @vitest-environment node
import { JSDOM } from 'jsdom';
import JSZip from 'jszip';
import { beforeEach, expect, it, vi } from 'vitest';
const mock = vi.hoisted(() => ({ invoke: vi.fn(), save: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: mock.invoke }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ open: vi.fn(), save: mock.save }));
vi.mock('@tauri-apps/plugin-fs', () => ({ readTextFile: vi.fn(), readFile: vi.fn(), writeTextFile: vi.fn() }));
const dom = new JSDOM('<!DOCTYPE html><html><body></body></html>');
Object.assign(dom.window, { __TAURI_INTERNALS__: {} });
const globals = globalThis as unknown as Record<string, unknown>;
globals.document = dom.window.document;
globals.window = dom.window;
globals.DOMParser = dom.window.DOMParser;
globals.Node = dom.window.Node;
globals.Element = dom.window.Element;

import { ImageAssetStore } from '../imageAssetService';
import { registerImageAsset } from '../mediaInsertionService';
import { persistPendingImageAssets, replaceBlobUrlsWithRelativePaths } from '../imageAssetPersistenceService';
import { exportToWord } from '../wordExportService';
import { captureWordPendingImages, getWordPendingImage, pendingWordImageMessageKey } from './pendingImage';
import { translate } from '../i18n';
import { saveFile } from '../fileService';
import type { OpenedFile } from '../../types/document';

beforeEach(() => { mock.invoke.mockReset(); mock.save.mockReset(); });

it('合成命名文档插入内存PNG，保存前后实际 Word 都嵌入准确字节，导出本身不落盘原件', async () => {
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
  const docPath = '/synthetic/sample.md';
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: png, mime: 'image/png', desiredName: 'sample.png' }, { docPath });
  expect(inserted.markdown).toContain('blob:');
  const file: OpenedFile = { path: docPath, name: 'sample.md', content: '插图案例\n\n' + inserted.markdown, lastSavedContent: '插图案例', dirty: true, fileType: 'markdown', diskBaseline: 'utf8' };
  // 只模拟明确传给原生文件层的合成路径/读写；实际 DOCX 构建、资源注册及保存实现均使用项目源码。
  const assets = new Map<string, number[]>();
  const readPaths: string[] = [];
  const exports: ArrayBuffer[] = [];
  const writes: string[] = [];
  mock.save.mockResolvedValue('/synthetic/export.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> | ArrayBuffer) => {
    if (cmd === 'write_binary_export') { exports.push(args as ArrayBuffer); return; }
    const record = args as Record<string, unknown>;
    if (cmd === 'write_managed_asset') {
      writes.push(cmd); assets.set('/synthetic/' + record.assetRelativePath, record.bytes as number[]);
      return 'sample.png';
    }
    if (cmd === 'write_opened_document') { writes.push(cmd); return; }
    if (cmd === 'read_presentation_resource') {
      const path = String(record.path); readPaths.push(path);
      const bytes = assets.get(path);
      if (!bytes) throw new Error('合成图片尚未落盘');
      return Uint8Array.from(bytes).buffer;
    }
    throw new Error('unexpected IPC: ' + cmd);
  });
  try {
    await exportToWord(file.content, file.name, undefined, file.path, captureWordPendingImages(store, file.content));
    const pre = await JSZip.loadAsync(exports[0]);
    const preText = await pre.file('word/document.xml')!.async('string');
    expect(preText).toContain('插图案例');
    expect(preText).not.toContain('[图片:');
    expect(preText).not.toContain('待落盘');
    const preMedia = pre.file(/^word\/media\/.+\.png$/);
    expect(preMedia).toHaveLength(1);
    expect(await preMedia[0].async('uint8array')).toEqual(png);
    expect(readPaths).toEqual([]);
    expect(file.dirty).toBe(true);
    expect(file.content).toContain('blob:');
    expect(store.get(inserted.asset.hash)?.savedNames).toBeUndefined();
    expect(writes).toEqual([]);
    const saved = await saveFile(file, async (path, source) => {
      const result = await persistPendingImageAssets(store, path, source);
      expect(result.failures).toEqual([]);
      return replaceBlobUrlsWithRelativePaths(source, result.replacements);
    });
    expect(saved.content).toContain('./sample.assets/sample.png');
    expect(saved.dirty).toBe(false);
    expect(writes).toEqual(['write_managed_asset', 'write_opened_document']);
    await exportToWord(saved.content, saved.name, undefined, saved.path, captureWordPendingImages(store, saved.content));
    const post = await JSZip.loadAsync(exports[1]);
    expect(await post.file('word/document.xml')!.async('string')).not.toContain('[图片:');
    const media = post.file(/^word\/media\/.+\.png$/);
    expect(media).toHaveLength(1);
    expect(await media[0].async('uint8array')).toEqual(png);
    expect(readPaths).toEqual(['/synthetic/sample.assets/sample.png']);
  } finally { store.clear(); }
});

const syntheticPng = (base64: string) => Uint8Array.from(Buffer.from(base64, 'base64'));
const red = syntheticPng('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC');
const green = syntheticPng('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNg+M8AAAICAQB7CYF4AAAAAElFTkSuQmCC');
const blue = syntheticPng('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYPgPAAEDAQAIicLsAAAAAElFTkSuQmCC');
const yellow = syntheticPng('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4/58BAAT/Af9dfQKHAAAAAElFTkSuQmCC');

it('同窗口同时导出两文档，混合已落盘和内存图片，各自的精确PNG与相对目录隔离', async () => {
  const store = new ImageAssetStore();
  const aPath = '/synthetic/a/a.md', bPath = '/synthetic/b/b.md';
  const a = await registerImageAsset(store, { bytes: red, mime: 'image/png', desiredName: 'same.png' }, { docPath: aPath });
  const b = await registerImageAsset(store, { bytes: blue, mime: 'image/png', desiredName: 'same.png' }, { docPath: bPath });
  const aText = '文档 A\n\n![原图](./saved.png)\n\n' + a.markdown;
  const bText = '文档 B\n\n![原图](./saved.png)\n\n' + b.markdown;
  const aImages = captureWordPendingImages(store, aText);
  const bImages = captureWordPendingImages(store, bText);
  expect([...aImages.keys()]).toEqual([a.asset.objectUrl]);
  expect([...bImages.keys()]).toEqual([b.asset.objectUrl]);
  let releaseA!: () => void;
  let signalA!: () => void;
  const aRead = new Promise<void>((resolve) => { signalA = resolve; });
  const aRelease = new Promise<void>((resolve) => { releaseA = resolve; });
  const reads: string[] = [];
  const exports = new Map<string, ArrayBuffer>();
  mock.save.mockImplementation(async ({ defaultPath }: { defaultPath: string }) => '/synthetic/' + defaultPath);
  mock.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> | ArrayBuffer, options?: { headers: Record<string, string> }) => {
    if (cmd === 'write_binary_export') {
      exports.set(decodeURIComponent(options!.headers['x-folia-export-path']), args as ArrayBuffer);
      return;
    }
    if (cmd !== 'read_presentation_resource') throw new Error('导出意外写入原件或资源');
    const path = String((args as Record<string, unknown>).path);
    reads.push(path);
    if (path === '/synthetic/a/saved.png') { signalA(); await aRelease; return green.buffer; }
    if (path === '/synthetic/b/saved.png') return yellow.buffer;
    throw new Error('未定义的合成图片路径');
  });
  try {
    const exportA = exportToWord(aText, 'a.md', undefined, aPath, aImages);
    await aRead;
    try {
      await exportToWord(bText, 'b.md', undefined, bPath, bImages);
    } finally { releaseA(); }
    await exportA;
    expect(reads).toEqual(['/synthetic/a/saved.png', '/synthetic/b/saved.png']);
    for (const [name, expected] of [['a', [red, green]], ['b', [blue, yellow]]] as const) {
      const zip = await JSZip.loadAsync(exports.get(`/synthetic/${name}.docx`)!);
      const media = await Promise.all(zip.file(/^word\/media\/.+\.png$/).map(async (part) => Buffer.from(await part.async('uint8array')).toString('base64')));
      expect(media.sort()).toEqual(expected.map((png) => Buffer.from(png).toString('base64')).sort());
      const xml = await zip.file('word/document.xml')!.async('string');
      expect(xml).toContain('文档 ' + name.toUpperCase());
      expect(xml).not.toContain('待落盘');
      expect(xml).not.toContain('[图片:');
    }
    expect(store.get(a.asset.hash)?.savedNames).toBeUndefined();
    expect(store.get(b.asset.hash)?.savedNames).toBeUndefined();
  } finally { store.clear(); }
});

it('恢复后失效的临时图片明确报错且不弹出保存框、不写文件', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  store.clear();
  await expect(exportToWord(inserted.markdown, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, inserted.markdown))).rejects.toMatchObject({ problem: 'missing' });
  expect(translate('zh-CN', pendingWordImageMessageKey('missing'))).toContain('临时图片已失效');
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.invoke).not.toHaveBeenCalled();
});

it('不支持的临时图片位置明确报错；代码示例中的图片语法不误报', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const text = '正文内联 ' + inserted.markdown.replace('（待落盘）', '');
  try {
    await expect(exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text))).rejects.toMatchObject({ problem: 'unsupportedPlacement' });
    expect(translate('zh-CN', pendingWordImageMessageKey('unsupportedPlacement'))).toContain('独立段落');
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
    mock.save.mockResolvedValue('/synthetic/a.docx');
    mock.invoke.mockResolvedValue(undefined);
    const code = '```markdown\n' + inserted.markdown + '\n```';
    await exportToWord(code, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, code));
    expect(mock.invoke).toHaveBeenCalledTimes(1);
    expect(mock.invoke.mock.calls[0][0]).toBe('write_binary_export');
  } finally { store.clear(); }
});

it('内存图片遵守现有格式与单图大小上限，不将不支持的格式当PNG', () => {
  const key = 'blob:synthetic';
  expect(() => getWordPendingImage(key, new Map([[key, { bytes: red, mime: 'image/webp' }]]))).toThrow('unsupported');
  expect(() => getWordPendingImage(key, new Map([[key, { bytes: new Uint8Array(20 * 1024 * 1024 + 1), mime: 'image/png' }]]))).toThrow('tooLarge');
  expect(() => getWordPendingImage(key, new Map([[key, { bytes: new Uint8Array(), mime: 'image/png' }]]))).toThrow('invalid');
});

it('已落盘资源读取失败保留原有 Word 文本占位契约，不扩大错误处理范围', async () => {
  mock.save.mockResolvedValue('/synthetic/a.docx');
  let output: ArrayBuffer | undefined;
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd === 'read_presentation_resource') throw new Error('合成磁盘图片不存在');
    if (cmd === 'write_binary_export') { output = args; return; }
    throw new Error('unexpected IPC: ' + cmd);
  });
  await exportToWord('![磁盘原图](./missing.png)', 'a.md', undefined, '/synthetic/a.md');
  const zip = await JSZip.loadAsync(output!);
  expect(await zip.file('word/document.xml')!.async('string')).toContain('[图片: 磁盘原图]');
  expect(zip.file(/^word\/media\/.+\.png$/)).toHaveLength(0);
});

// 三张独立生成的 1×1 普通位图，核对 ImageRun 原始格式和原始字节不被改标。
it.each([
  ['jpeg', 'jpg', '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAf/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFAEBAAAAAAAAAAAAAAAAAAAAA//EABQRAQAAAAAAAAAAAAAAAAAAAAD/2gAMAwEAAhEDEQA/AIiAYT//2Q=='],
  ['gif', 'gif', 'R0lGODdhAQABAIEAAAoUHgAAAAAAAAAAACwAAAAAAQABAAAIBAABBAQAOw=='],
  ['bmp', 'bmp', 'Qk06AAAAAAAAADYAAAAoAAAAAQAAAAEAAAABABgAAAAAAAQAAADEDgAAxA4AAAAAAAAAAAAAHhQKAA=='],
])('临时 %s 图片保留 Word media 类型和字节', async (mimeSub, ext, fixture) => {
  const bytes = syntheticPng(fixture);
  const store = new ImageAssetStore();
  try {
    const asset = await registerImageAsset(store, { bytes, desiredName: `sample.${ext}`, mime: `image/${mimeSub}` });
    mock.save.mockResolvedValue('/synthetic/export.docx');
    let output: ArrayBuffer | undefined;
    mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
      if (cmd !== 'write_binary_export') throw new Error('内存图片不应触发原件/资源读写');
      output = args;
    });
    await exportToWord(asset.markdown, 'sample.md', undefined, '/synthetic/sample.md', captureWordPendingImages(store, asset.markdown));
    const zip = await JSZip.loadAsync(output!);
    const media = zip.file(new RegExp(`^word/media/.+\\.${ext}$`));
    expect(media).toHaveLength(1);
    expect(await media[0].async('uint8array')).toEqual(bytes);
  } finally { store.clear(); }
});

it('尖括号临时图片正常导出并嵌入准确字节', async () => {
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: png, desiredName: 'sample.png', mime: 'image/png' });
  const text = '![插图](<' + inserted.asset.objectUrl + '>)';
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/angle.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd === 'write_binary_export') { output = args; return; }
    if (cmd === 'read_presentation_resource') throw new Error('synthetic file not found');
    throw new Error('unexpected IPC');
  });
  try {
    await exportToWord(text, 'angle.md', undefined, '/synthetic/angle.md', captureWordPendingImages(store, text));
    expect(output).toBeDefined();
    const zip = await JSZip.loadAsync(output!);
    expect(zip.file(/^word\/media\/.+\.png$/)).toHaveLength(1);
    expect(await zip.file(/^word\/media\/.+\.png$/)[0].async('uint8array')).toEqual(png);
  } finally { store.clear(); }
});

it('acceptance: a tilde-fenced Markdown example remains code in the exported Word', async () => {
  const png = Uint8Array.from(Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64'));
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: png, desiredName: 'example.png', mime: 'image/png' });
  const text = '~~~markdown\n' + inserted.markdown + '\n~~~';
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/example.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd === 'write_binary_export') { output = args; return; }
    throw new Error('unexpected IPC');
  });
  try {
    await exportToWord(text, 'example.md', undefined, '/synthetic/example.md', captureWordPendingImages(store, text));
    const zip = await JSZip.loadAsync(output!);
    expect(zip.file(/^word\/media\/.+/)).toHaveLength(0);
    expect(await zip.file('word/document.xml')!.async('string')).toContain('blob:');
  } finally { store.clear(); }
});


it('混合围栏和正文的重复临时图片逐项核对，短围栏及异字符不能提前闭合', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const url = inserted.asset.objectUrl;
  const code = ['~~~~markdown', '~~~', '```', `![示例](<${url}> "标题")`, '~~~~'].join('\n');
  const text = `${code}\n\n![正文](<${url}> "标题")\n\n![再次](${url})`;
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd !== 'write_binary_export') throw new Error('不应读取或写入原件');
    output = args;
  });
  try {
    await exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text));
    const zip = await JSZip.loadAsync(output!);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('blob:');
    expect((xml.match(/<w:drawing>/g) ?? [])).toHaveLength(2);
    expect(await zip.file(/^word\/media\/.+\.png$/)[0].async('uint8array')).toEqual(red);
    mock.save.mockClear();
    await expect(exportToWord(`${text}\n\n行内 ![漏图](<${url}>)`, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text))).rejects.toMatchObject({ problem: 'unsupportedPlacement' });
    expect(mock.save).not.toHaveBeenCalled();
  } finally { store.clear(); }
});

it('尖括号失效临时图片在保存之前明确失败', async () => {
  const store = new ImageAssetStore();
  const text = '![失效](<blob:synthetic-missing> "说明")';
  await expect(exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text))).rejects.toMatchObject({ problem: 'missing' });
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.invoke).not.toHaveBeenCalled();
});

it('围栏中带尾随文字的伪闭合及 HTML 表格都保持代码', async () => {
  const text = '~~~markdown\n~~~ not a closing fence\n<table><tr><td>示例</td></tr></table>\n~~~';
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/code.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd !== 'write_binary_export') throw new Error('unexpected IPC');
    output = args;
  });
  await exportToWord(text, 'code.md', undefined, '/synthetic/code.md');
  const zip = await JSZip.loadAsync(output!);
  const xml = await zip.file('word/document.xml')!.async('string');
  expect(xml).toContain('&lt;table&gt;');
  expect(xml).not.toContain('<w:tbl>');
});

it('不同临时图片逐地址核对：正文已嵌入不能抵消行内漏图', async () => {
  const store = new ImageAssetStore();
  const a = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const b = await registerImageAsset(store, { bytes: blue, desiredName: 'b.png', mime: 'image/png' });
  const text = `${a.markdown}\n\n行内 ![b](<${b.asset.objectUrl}>)`;
  try {
    await expect(exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text))).rejects.toMatchObject({ problem: 'unsupportedPlacement' });
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
  } finally { store.clear(); }
});

it('尖括号本地图片含空格及标题时读取正确路径并嵌入原图', async () => {
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/angle.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> | ArrayBuffer) => {
    if (cmd === 'write_binary_export') { output = args as ArrayBuffer; return; }
    if (cmd === 'read_presentation_resource') {
      expect((args as Record<string, unknown>).path).toBe('/synthetic/picture one.png');
      return red.buffer;
    }
    throw new Error('unexpected IPC');
  });
  await exportToWord('![本地图](<./picture one.png> "标题")', 'angle.md', undefined, '/synthetic/angle.md');
  const zip = await JSZip.loadAsync(output!);
  const media = zip.file(/^word\/media\/.+\.png$/);
  expect(media).toHaveLength(1);
  expect(await media[0].async('uint8array')).toEqual(red);
});

it.each([
  ['引用式', '![图][pic]\n\n[pic]: blob:synthetic-missing'],
  ['多行 alt', '![多行\n图片](blob:synthetic-missing)'],
  ['嵌套 alt', '![多层 [说明]](blob:synthetic-missing)'],
  ['实体地址', '![图](b&#108;ob:synthetic-missing)'],
  ['转义地址', '![图](blob\\:synthetic-missing)'],
  ['HTML 表格', '<table><tr><td><img src="b&#108;ob:synthetic-missing"></td></tr></table>'],
])('%s 临时图片不支持时保存前报错', async (_label, text) => {
  await expect(exportToWord(text, 'a.md', undefined, '/synthetic/a.md')).rejects.toMatchObject({ problem: expect.stringMatching(/missing|unsupportedPlacement/) });
  expect(mock.save).not.toHaveBeenCalled();
});

it('合法转义及实体路径按 Markdown 语义读取本地图并嵌入', async () => {
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: Record<string, unknown> | ArrayBuffer) => {
    if (cmd === 'write_binary_export') { output = args as ArrayBuffer; return; }
    if (cmd === 'read_presentation_resource') {
      expect((args as Record<string, unknown>).path).toBe('/synthetic/a(b)&c.png');
      return red.buffer;
    }
    throw new Error('unexpected IPC');
  });
  await exportToWord('![图](./a\\(b\\)&amp;c.png)', 'a.md', undefined, '/synthetic/a.md');
  const zip = await JSZip.loadAsync(output!);
  expect(await zip.file(/^word\/media\/.+\.png$/)[0].async('uint8array')).toEqual(red);
});

it('代码及普通链接中的 blob 不被当作图片', async () => {
  mock.save.mockResolvedValue('/synthetic/a.docx');
  let output: ArrayBuffer | undefined;
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd !== 'write_binary_export') throw new Error('unexpected IPC');
    output = args;
  });
  await exportToWord('`![x](blob:missing)`\n\n```\n![x](blob:missing)\n```\n\n[普通链接](blob:missing)', 'a.md');
  const zip = await JSZip.loadAsync(output!);
  expect(zip.file(/^word\/media\//)).toHaveLength(0);
  expect(mock.save).toHaveBeenCalledOnce();
});

it('已注册内存图片的实体地址可捕获并实际嵌入，引用式位置则阻止保存', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const url = inserted.asset.objectUrl;
  const encoded = url.replace('blob:', 'b&#108;ob&#58;');
  const text = `![图](${encoded})`;
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => {
    if (cmd !== 'write_binary_export') throw new Error('unexpected IPC');
    output = args;
  });
  try {
    await exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text));
    const zip = await JSZip.loadAsync(output!);
    expect(await zip.file(/^word\/media\/.+\.png$/)[0].async('uint8array')).toEqual(red);
    mock.save.mockClear();
    const reference = `![图][ref]\n\n[ref]: ${encoded}`;
    await expect(exportToWord(reference, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, reference))).rejects.toMatchObject({ problem: 'unsupportedPlacement', lines: [1] });
    expect(mock.save).not.toHaveBeenCalled();
  } finally { store.clear(); }
});

it('围栏中的注释开标记不吞正文图片，CRLF 与真实注释保持原行号', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const text = `\`\`\`\r\n<!-- 字面代码\r\n\`\`\`\r\n\r\n${inserted.markdown}\r\n-->\r\n\r\n<!-- 真注释 -->\r\n\r\n<table><tr><td>表格保留</td></tr></table>`;
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
  try {
    await exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text));
    const zip = await JSZip.loadAsync(output!);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('&lt;!-- 字面代码');
    expect(xml).toContain('表格保留');
    expect(xml).toContain('<w:tbl>');
    expect(xml).not.toContain('真注释');
    expect(await zip.file(/^word\/media\/.+\.png$/)[0].async('uint8array')).toEqual(red);
    mock.save.mockClear();
    const inline = text.replace(inserted.markdown, `正文 ${inserted.markdown}`);
    await expect(exportToWord(inline, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, inline))).rejects.toMatchObject({ problem: 'unsupportedPlacement', lines: [5] });
    expect(mock.save).not.toHaveBeenCalled();
  } finally { store.clear(); }
});

it('缩进代码同址图片不能抵消正文行内图片，且代码本身不读取图片', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const code = `    ${inserted.markdown}`;
  const text = `${code}\n\n行内 ${inserted.markdown}`;
  try {
    await expect(exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text))).rejects.toMatchObject({ problem: 'unsupportedPlacement', lines: [3] });
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
    let output: ArrayBuffer | undefined;
    mock.save.mockResolvedValue('/synthetic/a.docx');
    mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
    await exportToWord(`${code}\n\n正文文字`, 'a.md');
    const zip = await JSZip.loadAsync(output!);
    expect(zip.file(/^word\/media\//)).toHaveLength(0);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('blob:');
    expect(xml).toContain('正文文字');
  } finally { store.clear(); }
});


it('缩进代码中的 HTML 表格原样输出，后续普通表格及重复图片保留', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const text = `    <table><tr><td>代码表格</td></tr></table>\n\n${inserted.markdown}\n\n<table><tr><td>真实表格</td></tr></table>\n\n${inserted.markdown}`;
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
  try {
    await exportToWord(text, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, text));
    const zip = await JSZip.loadAsync(output!);
    const xml = await zip.file('word/document.xml')!.async('string');
    expect(xml).toContain('&lt;table&gt;');
    expect(xml).toContain('代码表格');
    expect(xml).toContain('真实表格');
    expect(xml.match(/<w:tbl>/g)).toHaveLength(1);
    expect(xml.match(/<w:drawing>/g)).toHaveLength(2);
    expect(await zip.file(/^word\/media\/.+\.png$/)[0].async('uint8array')).toEqual(red);
  } finally { store.clear(); }
});

it('HTMLBlock 内注释不泄露到 DOCX，CRLF 正文及代码中的字面注释保留', async () => {
  const text = ['<div>普通正文', '<!-- 隐藏备注甲', '隐藏备注乙 -->', '块内正文</div>', '', '```html', '<!-- 围栏字面 -->', '```', '', '    <!-- 缩进字面 -->', '', '最后正文'].join('\r\n');
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
  await exportToWord(text, 'a.md');
  const zip = await JSZip.loadAsync(output!);
  const xml = await zip.file('word/document.xml')!.async('string');
  expect(xml).not.toContain('隐藏备注甲');
  expect(xml).not.toContain('隐藏备注乙');
  expect(xml).toContain('普通正文');
  expect(xml).toContain('块内正文');
  expect(xml).toContain('最后正文');
  expect(xml).toContain('&lt;!-- 围栏字面 --&gt;');
  expect(xml).toContain('&lt;!-- 缩进字面 --&gt;');
});

it('Unicode 大小写折叠引用图片保存前拒绝，普通链接及代码对照可导出', async () => {
  const store = new ImageAssetStore();
  const inserted = await registerImageAsset(store, { bytes: red, desiredName: 'a.png', mime: 'image/png' });
  const definition = `[straße]: ${inserted.asset.objectUrl}`;
  const image = `![图片][STRASSE]\n\n${definition}`;
  try {
    expect(captureWordPendingImages(store, image).has(inserted.asset.objectUrl)).toBe(true);
    await expect(exportToWord(image, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, image))).rejects.toMatchObject({ problem: 'unsupportedPlacement', lines: [1] });
    expect(mock.save).not.toHaveBeenCalled();
    expect(mock.invoke).not.toHaveBeenCalled();
    let output: ArrayBuffer | undefined;
    mock.save.mockResolvedValue('/synthetic/a.docx');
    mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
    const control = `[普通链接][STRASSE]\n\n\`![行内代码][STRASSE]\`\n\n\`\`\`\n![围栏代码][STRASSE]\n\`\`\`\n\n    ![缩进代码][STRASSE]\n\n${definition}`;
    await exportToWord(control, 'a.md', undefined, '/synthetic/a.md', captureWordPendingImages(store, control));
    expect(mock.save).toHaveBeenCalledOnce();
    const zip = await JSZip.loadAsync(output!);
    expect(zip.file(/^word\/media\//)).toHaveLength(0);
  } finally { store.clear(); }
});

it('HTMLBlock 只遮盖实际注释，属性和 script 中的字面标记保留', async () => {
  const text = '<div title="<!-- 属性字面 -->">正文<!-- 私密备注 --></div>\n\n<script>const x = "<!-- 脚本字面 -->";</script>';
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
  await exportToWord(text, 'a.md');
  const zip = await JSZip.loadAsync(output!);
  const xml = await zip.file('word/document.xml')!.async('string');
  expect(xml).not.toContain('私密备注');
  expect(xml).toContain('属性字面');
  expect(xml).toContain('脚本字面');
  expect(xml).toContain('正文');
});

it.each([
  ['unicode 定义与 ASCII 图片', '![图][STRASSE]\r\n\r\n[straße]: blob:synthetic-missing', 1],
  ['unicode 图片与 ASCII 定义', '![图][straße]\n\n[STRASSE]: blob:synthetic-missing', 1],
  ['希腊字母末尾 sigma', '![图][ΟΣ]\n\n[ος]: blob:synthetic-missing', 1],
])('%s', async (_label, text, line) => {
  await expect(exportToWord(text, 'a.md')).rejects.toMatchObject({ problem: 'unsupportedPlacement', lines: [line] });
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.invoke).not.toHaveBeenCalled();
});

it('跨 HTMLBlock 空行的注释不泄露，同时保留中间代码里的字面闭合标记', async () => {
  const text = '<div>正文\n<!-- 跨块秘密一\n\n```\n字面代码 -->\n```\n\n跨块秘密二 -->\n</div>\n\n结束正文';
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
  await exportToWord(text, 'a.md');
  const zip = await JSZip.loadAsync(output!);
  const xml = await zip.file('word/document.xml')!.async('string');
  expect(xml).not.toContain('跨块秘密一');
  expect(xml).not.toContain('跨块秘密二');
  expect(xml).toContain('字面代码 --&gt;');
  expect(xml).toContain('结束正文');
});

it('普通中文引用式图片与无关 blob 定义不应被误报', async () => {
  const text = '![图片][证据]\n\n![图][STRASSE]\n\n[证据]: ./normal.png\n[STRASSE]: ./normal.png\n[straße]: blob:synthetic-missing\n[other]: blob:synthetic-missing';
  let output: ArrayBuffer | undefined;
  mock.save.mockResolvedValue('/synthetic/a.docx');
  mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
  await exportToWord(text, 'a.md');
  expect(mock.save).toHaveBeenCalledOnce();
  expect(await JSZip.loadAsync(output!)).toBeDefined();
});

it.each([
  ['a&amp;b', 'a&b'],
  ['a\\*b', 'a*b'],
  ['a b', 'a\u00a0b'],
  ['a b', 'a\u3000b'],
])('引用标签 %s 与 %s 不会因实体、转义或非 ASCII 空格被合并', async (ordinary, pending) => {
  for (const definitions of [
    `[${ordinary}]: ./normal.png\n[${pending}]: blob:synthetic-missing`,
    `[${pending}]: blob:synthetic-missing\n[${ordinary}]: ./normal.png`,
  ]) {
    mock.save.mockClear();
    mock.invoke.mockClear();
    await expect(exportToWord(`![图][${pending}]\n\n${definitions}`, 'a.md'))
      .rejects.toMatchObject({ problem: 'unsupportedPlacement', lines: [1] });
    expect(mock.save).not.toHaveBeenCalled();
    mock.save.mockResolvedValue('/synthetic/a.docx');
    let output: ArrayBuffer | undefined;
    mock.invoke.mockImplementation(async (cmd: string, args: ArrayBuffer) => { if (cmd === 'write_binary_export') output = args; });
    await exportToWord(`![普通图][${ordinary}]\n\n${definitions}`, 'a.md');
    expect(mock.save).toHaveBeenCalledOnce();
    expect(await JSZip.loadAsync(output!)).toBeDefined();
  }
});

it('跨 HTMLBlock 注释仅有代码中的字面闭合标记时停止导出，避免吞掉后续正文', async () => {
  const text = '<div>正文\n<!-- 未闭合备注\n\n```\n字面代码 -->\n```\n\n必须保留的后续正文';
  await expect(exportToWord(text, 'a.md')).rejects.toThrow('Unclosed HTML comment at line 2');
  expect(mock.save).not.toHaveBeenCalled();
  expect(mock.invoke).not.toHaveBeenCalled();
});
