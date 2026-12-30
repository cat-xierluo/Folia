import { diagnosticLog, bindDiagnosticRequest } from './diagnosticLog';
import { translate } from './i18n';
import { open, save } from '@tauri-apps/plugin-dialog';
import { readTextFile, readFile, writeTextFile } from '@tauri-apps/plugin-fs';
import type { OpenedFile } from '../types/document';
import type { DefaultEncoding } from './settingsService';
import { normalizeMarkdownImagePaths } from './markdownImagePathNormalizer';

function isTauriRuntime(): boolean {
  return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

function fileNameFromPath(path: string): string {
  return path.split(/[\\/]/).pop() || '未命名';
}

function bytesToUint8Array(data: ArrayBuffer | Uint8Array | number[]): Uint8Array {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(data);
}

async function readDocumentBytes(path: string): Promise<Uint8Array> {
  if (isTauriRuntime()) {
    const { invoke } = await import('@tauri-apps/api/core');
    // 后端 read_opened_document 现以 tauri::ipc::Response 返回原始字节，
    // invoke 解析为 ArrayBuffer，避免 Vec<u8> 经 JSON 数字数组序列化的内存膨胀（ISS-159）。
    const data = await invoke<ArrayBuffer | Uint8Array | number[]>('read_opened_document', { path });
    return bytesToUint8Array(data);
  }

  return readFile(path);
}

class InvalidDocumentEncodingError extends Error {
  readonly encoding: DefaultEncoding;

  constructor(encoding: DefaultEncoding) {
    super(`Document contains bytes that cannot be decoded as ${encoding}`);
    this.name = 'InvalidDocumentEncodingError';
    this.encoding = encoding;
  }
}

function decodeText(data: Uint8Array, encoding: DefaultEncoding): string {
  const label = encoding === 'UTF-8' ? 'utf-8' : encoding.toLowerCase();
  // A decoded replacement character would otherwise become part of the editable
  // document and could be saved over the original bytes. Valid literal U+FFFD
  // remains allowed: only invalid byte sequences are rejected.
  const decoder = new TextDecoder(label, { fatal: true });
  try {
    return decoder.decode(data);
  } catch {
    throw new InvalidDocumentEncodingError(encoding);
  }
}

function matchesUtf8(actual: Uint8Array, content: string): boolean {
  const expected = new TextEncoder().encode(content);
  if (actual.byteLength !== expected.byteLength) return false;
  for (let i = 0; i < actual.byteLength; i++) {
    if (actual[i] !== expected[i]) return false;
  }
  return true;
}

// 编码转换、BOM 处理和图片地址归一化都可能丢失原始表示。只在这些情况下
// 保存摘要，避免再把整份原文塞进会话。摘要不可用时仍能打开，禁止无依据写回。
async function originalDigest(bytes: Uint8Array): Promise<OpenedFile['diskBaseline']> {
  if (!globalThis.crypto?.subtle) return undefined;
  try {
    const buffer = bytes.buffer instanceof ArrayBuffer && bytes.byteLength === bytes.buffer.byteLength
      ? bytes.buffer : toArrayBuffer(bytes);
    const digest = await crypto.subtle.digest('SHA-256', buffer);
    return `sha256:${Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
  } catch {
    return undefined;
  }
}

export async function matchesDiskVersion(file: Pick<OpenedFile, 'path' | 'content' | 'diskBaseline'>): Promise<boolean> {
  if (!file.diskBaseline) return false;
  const actual = await readDocumentBytes(file.path);
  if (file.diskBaseline === 'utf8') return matchesUtf8(actual, file.content);
  return file.diskBaseline === await originalDigest(actual);
}

function toArrayBuffer(data: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(data.byteLength);
  copy.set(data);
  return copy.buffer;
}

// 后端 read_opened_document 拒绝超大文件时返回的错误特征（ISS-159）。
// 与 lib.rs 的超限文案一一对应；契约守卫见 fileService.test.ts 的 BACKEND_OVERSIZED_FILE_ERROR。
const OVERSIZED_FILE_PATTERN = /file too large/i;

// ISS-172：后端 read_opened_document / write_opened_document 命中敏感路径黑名单
//（/etc /System / C:\Windows 等）时返回的错误特征。与 lib.rs 的
// `path is on the denied roots list` 文案一一对应；契约守卫见
// fileService.test.ts 的 BACKEND_DENIED_PATH_ERROR。
const DENIED_PATH_PATTERN = /denied roots list/i;

// ISS-200 review MAJOR-1:fileService 对 oversized / denied-path / invalid-encoding 错误已弹
// 原生提示后才 throw。AppLayout 的 notifyIoError 兜底需跳过这些错误,否则
// 用户对同一错误连看两个对话框。导出此判定作为单一事实来源(pattern 与
// 上方两个内部 pattern 保持同步)。
export function isAlreadyNotifiedFileError(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return OVERSIZED_FILE_PATTERN.test(text) || DENIED_PATH_PATTERN.test(text) || error instanceof InvalidDocumentEncodingError;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// 非法编码读取明确停止并引导用户在设置里选择正确编码。
async function notifyInvalidEncodingIfApplicable(error: unknown, name: string): Promise<void> {
  if (!isTauriRuntime() || !(error instanceof InvalidDocumentEncodingError)) return;
  const [{ getSettings }, { message }] = await Promise.all([
    import('./settingsService'),
    import('@tauri-apps/plugin-dialog'),
  ]);
  await message(translate(getSettings().locale, 'openFileInvalidEncodingMessage', { encoding: error.encoding }), {
    title: name,
    kind: 'warning',
  });
}

// 命中超大文件错误时弹出原生提示，让用户知道为何打开失败（而非静默吞掉）。
async function notifyOversizedFileIfApplicable(error: unknown, name: string): Promise<void> {
  if (!isTauriRuntime()) return;
  if (!OVERSIZED_FILE_PATTERN.test(describeError(error))) return;
  const [{ getSettings }, { message }] = await Promise.all([
    import('./settingsService'),
    import('@tauri-apps/plugin-dialog'),
  ]);
  await message(translate(getSettings().locale, 'openFileTooLargeMessage'), {
    title: name,
    kind: 'warning',
  });
}

// ISS-172：命中敏感路径黑名单时弹出原生提示，避免用户 Save-As 到 symlink
// 指向 /etc 的目录、或 Finder「打开方式」选到 C:\Windows 等敏感文件时
// 静默失败（无提示 = 用户误以为保存/打开成功）。
async function notifyDeniedPathIfApplicable(error: unknown, name: string): Promise<void> {
  if (!isTauriRuntime()) return;
  if (!DENIED_PATH_PATTERN.test(describeError(error))) return;
  const [{ getSettings }, { message }] = await Promise.all([
    import('./settingsService'),
    import('@tauri-apps/plugin-dialog'),
  ]);
  await message(translate(getSettings().locale, 'openFileDeniedPathMessage'), {
    title: name,
    kind: 'warning',
  });
}

export async function readTextWithEncoding(path: string, encoding: DefaultEncoding): Promise<string> {
  if (isTauriRuntime()) {
    return decodeText(await readDocumentBytes(path), encoding);
  }

  if (encoding === 'UTF-8') {
    return readTextFile(path);
  }

  const data = await readFile(path);
  return decodeText(data, encoding);
}

export async function openFile(encoding: DefaultEncoding = 'UTF-8'): Promise<OpenedFile | null> {
  const selected = await open({
    multiple: false,
    filters: [
      { name: 'Markdown', extensions: ['md', 'markdown'] },
      { name: 'HTML', extensions: ['html', 'htm'] },
      { name: 'Word 文档', extensions: ['docx'] },
      { name: 'All', extensions: ['*'] },
    ],
  });

  if (!selected) return null;

  const path = selected as string;
  return openPath(path, encoding);
}

export async function openPath(path: string, encoding: DefaultEncoding = 'UTF-8'): Promise<OpenedFile> {
  const request = diagnosticLog.nextRequest();
  diagnosticLog.record('read-start', { request });
  try {
    const file = await readPath(path, encoding);
    bindDiagnosticRequest(file, request);
    diagnosticLog.record('read-complete', { request });
    return file;
  } catch (error) {
    diagnosticLog.record('read-error', { request });
    throw error;
  }
}

async function readPath(path: string, encoding: DefaultEncoding): Promise<OpenedFile> {
  const name = fileNameFromPath(path);
  const ext = path.split('.').pop()?.toLowerCase();

  try {
    if (ext === 'docx') {
      const data = await readDocumentBytes(path);
      const { convertDocxToHtml } = await import('./docxPreviewService');
      const docxHtml = await convertDocxToHtml(toArrayBuffer(data));
      return { path, name, content: '', dirty: false, lastSavedContent: '', fileType: 'docx', docxHtml };
    }

    const bytes = isTauriRuntime() ? await readDocumentBytes(path) : undefined;
    const content = bytes ? decodeText(bytes, encoding) : await readTextWithEncoding(path, encoding);
    const fileType = ext === 'html' || ext === 'htm' ? 'html' as const : 'markdown' as const;

    // ISS-194 / DEC-140：转录 / 导出工具常产出 `![…](./含 空格/xxx.webp)` 这类
    // 目标地址含未转义空格的图片语法。CommonMark 规定非 `<>` 包裹的行内图片
    // 目标不允许空格，Vditor 的 Lute 严格遵循——整段按普通文本渲染、不产生
    // <img>，后续 localImageResolver 无从处理（用户症状：插图不渲染）。
    // 读盘装载层统一归一化（未转义空格 → %20，围栏/行内代码内容保留）。
    // content 与 lastSavedContent 同步取归一化结果，dirty 判定不受影响；
    // 用户不编辑则磁盘文件永不重写，编辑保存时落盘的是等价且严格合法的
    // Markdown。所有读盘路径（打开 / 自动重载 / 系统「打开方式」）都经
    // openPath 收口，单点接入即全覆盖。HTML 文件不经此处理
    // （htmlPresentationService 自行内联本地资源）。
    const normalizedContent = fileType === 'markdown'
      ? normalizeMarkdownImagePaths(content)
      : content;

    const diskBaseline = !bytes ? undefined : matchesUtf8(bytes, normalizedContent) ? 'utf8' : await originalDigest(bytes);
    return { path, name, content: normalizedContent, dirty: false, lastSavedContent: normalizedContent, fileType, diskBaseline };
  } catch (error) {
    // 超大文件由后端在读取前拒绝；这里给出可见提示后再向上抛出（ISS-159）。
    await notifyOversizedFileIfApplicable(error, name);
    // ISS-172：路径黑名单命中同样弹原生提示，避免用户误以为打开成功。
    await notifyDeniedPathIfApplicable(error, name);
    await notifyInvalidEncodingIfApplicable(error, name);
    throw error;
  }
}

// 先选定最终路径，才能把内存图片写到对应目录。取消选择时不调用准备函数。
type PrepareContent = (path: string, source: string) => Promise<string | null>;

// 同一窗口内，同一路径的准备与写入不能倒序完成。独立文档无需相互等待。
const pendingWrites = new Map<string, Promise<void>>();

export async function saveFile(file: OpenedFile, prepare?: PrepareContent): Promise<OpenedFile> {
  return traceSave(file, () => file.path ? writeDocument(file, file.path, prepare) : saveFileAsImpl(file, prepare));
}

async function traceSave(original: OpenedFile, save: () => Promise<OpenedFile>): Promise<OpenedFile> {
  const request = diagnosticLog.nextRequest();
  diagnosticLog.record('save-start', { request });
  try {
    const file = await save();
    // saveFileAs 取消时按既有契约返回原对象；取消不冒充完成，也不改写原读取关联。
    if (file === original) diagnosticLog.record('save-cancelled', { request });
    else {
      bindDiagnosticRequest(file, request);
      diagnosticLog.record('save-complete', { request });
    }
    return file;
  } catch (error) {
    diagnosticLog.record('save-error', { request });
    throw error;
  }
}

async function writeDocument(file: OpenedFile, path: string, prepare?: PrepareContent): Promise<OpenedFile> {
  const previous = pendingWrites.get(path) ?? Promise.resolve();
  const result = previous.then(() => commitDocument(file, path, prepare));
  // 队尾只表示本次已结束。原错误交回该次保存者，不能让后续重试一起失败。
  const tail = result.then(() => {}, () => {});
  pendingWrites.set(path, tail);
  try {
    return await result;
  } finally {
    if (pendingWrites.get(path) === tail) pendingWrites.delete(path);
  }
}

async function commitDocument(file: OpenedFile, path: string, prepare?: PrepareContent): Promise<OpenedFile> {
  const name = fileNameFromPath(path);
  try {
    // 先换算历史相对链接，再落盘新插入的图片。后者已经使用目标目录，不能再次换算。
    let source = file.content;
    if (!file.path && file.resourceBasePath) {
      const { rebaseDocumentResources } = await import('./rebaseDocumentResources');
      source = await rebaseDocumentResources(source, file.resourceBasePath, path, file.fileType);
    }
    // 先加载原生入口，避免准备函数确认版本后再等待模块加载。
    const invoke = isTauriRuntime() ? (await import('@tauri-apps/api/core')).invoke : undefined;
    const content = prepare ? await prepare(path, source) : source;
    if (content === null) return file;
    if (invoke) {
      await invoke('write_opened_document', { path, content });
    } else {
      await writeTextFile(path, content);
    }
    const saved: OpenedFile = { ...file, path, name, content, dirty: false, lastSavedContent: content, diskBaseline: 'utf8' };
    delete saved.resourceBasePath;
    return saved;
  } catch (error) {
    await notifyDeniedPathIfApplicable(error, name);
    throw error;
  }
}

export async function saveFileAs(file: OpenedFile, prepare?: PrepareContent): Promise<OpenedFile> {
  return traceSave(file, () => saveFileAsImpl(file, prepare));
}

async function saveFileAsImpl(file: OpenedFile, prepare?: PrepareContent): Promise<OpenedFile> {
  const path = await save({
    defaultPath: file.name || 'untitled.md',
    filters: [
      { name: 'Markdown', extensions: ['md'] },
      { name: 'HTML', extensions: ['html', 'htm'] },
    ],
  });
  return path ? writeDocument(file, path, prepare) : file;
}
