import {
  Document,
  Packer,
  Paragraph,
  TextRun,
  ImageRun,
  AlignmentType,
  HeadingLevel,
  Footer,
  Header,
  PageNumber,
  type FileChild,
} from 'docx';

import type { PresetConfig } from './types';
import { getPreset, DEFAULT_PRESET_ID } from './config';
import {
  createFormattedRuns,
  ptToHalfPt,
  ptToTwip,
  parseAlignment,
} from './formatter';
import { getMarkdownStyle, getMarkdownStyleName, getStyle, mergeFont as mergeStyleFont } from './style-mapping';
import {
  isMarkdownTableRow,
  isMarkdownTableStart,
  createMarkdownTable,
  createHtmlTable,
} from './table-handler';
import {
  createMermaidFallback,
  createCodeFallback,
} from './chart-handler';
import { findHtmlTableBlocks } from '../htmlTableBlockService';
import { getWordPendingImage, PendingWordImageError, type WordPendingImages } from './pendingImage';
import { parseCommonmarkSource, decodeMarkdownImageDestination, markdownBlobImageReferences, markdownFenceClose, markdownFenceOpen, markdownImagesInText } from '../markdownImagePathNormalizer';

interface WordPendingExport {
  images?: WordPendingImages;
  handledBlobImages: Set<number>;
  codeLines: Set<number>;
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * 将 Markdown 内容转换为 Word 文档 Blob。
 *
 * @param content  Markdown 源文本
 * @param preset   导出预设，未提供时使用默认预设 (legal)
 * @param options  本次导出的相对资源路径基准及内存图片快照
 */
export async function markdownToDocx(
  content: string,
  preset?: PresetConfig,
  options?: { fileName?: string; docPath?: string; pendingImages?: WordPendingImages },
): Promise<Blob> {
  // 图片读取期间可切换标签开始另一份导出；路径必须始终属于本次调用。
  return markdownToDocxInner(content, preset, options?.docPath, options?.pendingImages);
}

/** 在 HTMLBlock 内识别注释，不把属性值或原始文本元素里的字面标记当成注释。 */
function htmlBlockComments(source: string, from: number, to: number, codeRanges: Array<{ from: number; to: number }>): Array<{ from: number; to: number }> {
  const ranges: Array<{ from: number; to: number }> = [];
  const rawText = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes', 'plaintext']);
  let cursor = from;
  let rawTag: string | undefined;
  while (cursor < to) {
    if (rawTag) {
      if (rawTag === 'plaintext') break;
      const close = new RegExp(`</${rawTag}(?=[\\s/>])`, 'ig');
      close.lastIndex = cursor;
      const match = close.exec(source);
      if (!match || match.index >= to) break;
      cursor = match.index;
      rawTag = undefined;
    }
    const start = source.indexOf('<', cursor);
    if (start < 0 || start >= to) break;
    if (source.startsWith('<!--', start)) {
      // 注释可跨过 HTMLBlock 的空行边界；代码中的闭合标记是字面内容。
      const endMatch = /^(?:<!-->|<!--->)|--!?>/g;
      const remainder = source.slice(start);
      let match: RegExpExecArray | null;
      let end = -1;
      while ((match = endMatch.exec(remainder))) {
        const position = start + match.index;
        if (!codeRanges.some((range) => position >= range.from && position < range.to)) {
          end = position + match[0].length;
          break;
        }
      }
      if (end < 0) {
        const line = source.slice(0, start).split('\n').length;
        throw new Error(`Unclosed HTML comment at line ${line}; export stopped to preserve document contents.`);
      }
      let part = start;
      for (const range of codeRanges) {
        if (range.to <= part || range.from >= end) continue;
        if (range.from > part) ranges.push({ from: part, to: range.from });
        part = Math.max(part, range.to);
      }
      if (part < end) ranges.push({ from: part, to: end });
      cursor = end;
      continue;
    }
    const tag = /^<\s*(\/?)([A-Za-z][A-Za-z0-9:-]*)/.exec(source.slice(start, to));
    if (!tag) { cursor = start + 1; continue; }
    let end = start + tag[0].length;
    let quote = '';
    for (; end < to; end++) {
      const char = source[end];
      if (quote) { if (char === quote) quote = ''; }
      else if (char === '"' || char === "'") quote = char;
      else if (char === '>') { end++; break; }
    }
    const name = tag[2].toLowerCase();
    if (!tag[1] && rawText.has(name)) rawTag = name;
    cursor = end;
  }
  return ranges;
}

async function markdownToDocxInner(
  content: string,
  preset?: PresetConfig,
  docPath?: string,
  pendingImages?: WordPendingImages,
): Promise<Blob> {
  const config = preset ?? getPreset(DEFAULT_PRESET_ID);

  // 源位置始终对应原文；仅遮盖语法树确认的注释，保持 CRLF 和字符偏移。
  const comments: Array<{ from: number; to: number }> = [];
  const codeLines = new Set<number>();
  const codeRanges: Array<{ from: number; to: number }> = [];
  const htmlBlocks: Array<{ from: number; to: number }> = [];
  parseCommonmarkSource(content).iterate({
    enter(node) {
      if (node.name === 'Comment' || node.name === 'CommentBlock') {
        comments.push({ from: node.from, to: node.to });
        return false;
      }
      if (node.name === 'HTMLBlock') {
        htmlBlocks.push({ from: node.from, to: node.to });
        return false;
      }
      if (node.name === 'FencedCode' || node.name === 'CodeBlock' || node.name === 'InlineCode') {
        codeRanges.push({ from: node.from, to: node.to });
      }
      if (node.name === 'CodeBlock') {
        let start = content.lastIndexOf('\n', node.from - 1) + 1;
        while (start < node.to) {
          codeLines.add(start);
          const next = content.indexOf('\n', start);
          if (next < 0) break;
          start = next + 1;
        }
        return false;
      }
    },
  });
  for (const block of htmlBlocks) comments.push(...htmlBlockComments(content, block.from, block.to, codeRanges));
  comments.sort((a, b) => b.from - a.from);
  let processed = content;
  for (const { from, to } of comments) {
    processed = processed.slice(0, from) + processed.slice(from, to).replace(/[^\r\n]/g, ' ') + processed.slice(to);
  }

  const pendingExport: WordPendingExport = { images: pendingImages, handledBlobImages: new Set(), codeLines };
  const paragraphs = await parseLines(processed, config, docPath, pendingExport);
  const positions: Array<{ url: string; from: number }> = [];
  markdownBlobImageReferences(content, undefined, positions);
  const missing = positions.filter(({ from }) => !pendingExport.handledBlobImages.has(from));
  if (missing.length) {
    const lines = missing.map(({ from }) => content.slice(0, from).split('\n').length);
    throw new PendingWordImageError('unsupportedPlacement', [...new Set(lines)].sort((a, b) => a - b));
  }

  // 3. 组装文档
  const doc = new Document({
    styles: {
      default: {
        document: {
          run: {
            font: {
              eastAsia: config.fonts.default.name,
              ascii: config.fonts.default.ascii,
            },
            size: ptToHalfPt(config.fonts.default.size),
          },
        },
      },
    },
    sections: [
      {
        properties: {
          page: {
            size: {
              width: cmToTwip(config.page.width),
              height: cmToTwip(config.page.height),
            },
            margin: {
              top: cmToTwip(config.page.margin_top),
              bottom: cmToTwip(config.page.margin_bottom),
              left: cmToTwip(config.page.margin_left),
              right: cmToTwip(config.page.margin_right),
            },
          },
        },
        ...buildPageNumber(config),
        children: paragraphs,
      },
    ],
  });

  return Packer.toBlob(doc);
}

// ---------------------------------------------------------------------------
// State machine
// ---------------------------------------------------------------------------

type ParserState = 'normal' | 'code_block' | 'mermaid_block';

// Exported for Word export parser regression tests.
export async function parseLines(content: string, config: PresetConfig, docPath?: string, pendingExport?: WordPendingExport): Promise<FileChild[]> {
  const paragraphs: FileChild[] = [];
  const tableBlocks = findHtmlTableBlocks(content);
  let cursor = 0;

  for (const block of tableBlocks) {
    if (block.start > cursor) {
      paragraphs.push(...await parseMarkdownLines(content.slice(cursor, block.start), config, docPath, pendingExport, cursor));
    }

    paragraphs.push(createHtmlTable(block.html, config));
    cursor = block.end;
  }

  if (cursor < content.length) {
    paragraphs.push(...await parseMarkdownLines(content.slice(cursor), config, docPath, pendingExport, cursor));
  }

  return paragraphs;
}

async function parseMarkdownLines(content: string, config: PresetConfig, docPath?: string, pendingExport?: WordPendingExport, baseOffset = 0): Promise<FileChild[]> {
  const paragraphs: FileChild[] = [];
  const lines = content.split('\n');

  let state: ParserState = 'normal';
  let buffer: string[] = [];
  let codeLanguage = '';
  let fenceMarker = '';

  // 用于暂存连续引用行和连续表格行
  let quoteBuffer: string[] = [];
  let tableBuffer: string[] = [];

  const flushQuote = () => {
    if (quoteBuffer.length > 0) {
      paragraphs.push(addQuote(quoteBuffer.join('\n'), config));
      quoteBuffer = [];
    }
  };

  const flushTable = () => {
    if (tableBuffer.length > 0) {
      const start = tableBuffer.findIndex(
        (line, index) => index + 1 < tableBuffer.length && isMarkdownTableStart(line, tableBuffer[index + 1]),
      );
      // 连续管道行中，合法表格可能从中间才开始。此前的行仍为正文。
      for (const tl of start < 0 ? tableBuffer : tableBuffer.slice(0, start)) {
        paragraphs.push(addParagraph(tl, config));
      }
      if (start >= 0) {
        paragraphs.push(createMarkdownTable(tableBuffer.slice(start), config));
      }
      tableBuffer = [];
    }
  };

  let lineOffset = baseOffset;
  for (const rawLine of lines) {
    const currentOffset = lineOffset;
    lineOffset += rawLine.length + 1;
    const line = rawLine;

    // ---- code_block ----
    if (state === 'code_block') {
      if (markdownFenceClose(line, fenceMarker)) {
        paragraphs.push(...addCodeBlock(buffer, codeLanguage, config));
        buffer = [];
        state = 'normal';
      } else {
        buffer.push(line);
      }
      continue;
    }

    // ---- mermaid_block ----
    if (state === 'mermaid_block') {
      if (markdownFenceClose(line, fenceMarker)) {
        paragraphs.push(...createMermaidFallback(buffer.join('\n'), config));
        buffer = [];
        state = 'normal';
      } else {
        buffer.push(line);
      }
      continue;
    }

    // ---- normal ----

    if (pendingExport?.codeLines.has(currentOffset)) {
      flushQuote();
      flushTable();
      paragraphs.push(...addCodeBlock([line.replace(/^(?: {4}|\t)/, '')], '', config));
      continue;
    }

    const opening = markdownFenceOpen(line);
    if (opening) {
      flushQuote();
      flushTable();
      fenceMarker = opening;
      codeLanguage = line.trimStart().slice(opening.length).trim();
      state = opening[0] === '`' && codeLanguage === 'mermaid' ? 'mermaid_block' : 'code_block';
      buffer = [];
      continue;
    }

    // --- 以下均为 normal 状态下的模式匹配 ---

    // 1. 空行
    if (line.trim() === '') {
      flushQuote();
      flushTable();
      continue;
    }

    // 2. 水平线
    if (/^[-*_]{3,}\s*$/.test(line.trim())) {
      flushQuote();
      flushTable();
      paragraphs.push(addHorizontalRule(config));
      continue;
    }

    // 3. 任务列表
    if (/^[-*+]\s+\[[ xX]\]\s/.test(line)) {
      flushQuote();
      flushTable();
      paragraphs.push(addTaskList(line, config));
      continue;
    }

    // 4. 无序列表
    if (/^[-*+]\s+/.test(line)) {
      flushQuote();
      flushTable();
      paragraphs.push(addBulletList(line, config));
      continue;
    }

    // 5. 有序列表
    if (/^\d+[.)]\s+/.test(line)) {
      flushQuote();
      flushTable();
      paragraphs.push(addNumberedList(line, config));
      continue;
    }

    // 6. 引用（连续 > 行合并）
    if (/^>\s?/.test(line)) {
      flushTable();
      quoteBuffer.push(line.replace(/^>\s?/, ''));
      continue;
    }
    // 非引用行中断引用收集
    flushQuote();

    // 7. 图片（独立行）
    const imageLine = line.trim();
    const images = markdownImagesInText(imageLine);
    const imgMatch = images.length === 1 && images[0].start === 0 && images[0].end === imageLine.length ? images[0] : undefined;
    if (imgMatch) {
      flushTable();
      const imgParagraphs = await addImage(decodeMarkdownImageDestination(imgMatch.destination), imgMatch.alt, config, docPath, pendingExport);
      paragraphs.push(...imgParagraphs);
      if (pendingExport && /^blob:/i.test(decodeMarkdownImageDestination(imgMatch.destination))) {
        pendingExport.handledBlobImages.add(currentOffset + line.indexOf(imageLine) + imgMatch.start);
      }
      continue;
    }
    // 兼容原有非临时图片的宽松路径（例如未经规范化的含空格路径）。
    const legacyImage = imageLine.match(/^!\[([^\]]*)\]\(([^)]+)\)$/);
    if (legacyImage && !/^<?blob:/i.test(legacyImage[2])) {
      flushTable();
      paragraphs.push(...await addImage(legacyImage[2], legacyImage[1], config, docPath, pendingExport));
      continue;
    }

    // 8. 标题（ISS-181 第二期：支持 H1-H6，此前正则只到 4，##### / ###### 被当普通文本）
    const headingMatch = line.match(/^(#{1,6})\s+(.+)$/);
    if (headingMatch) {
      flushTable();
      const level = Math.min(headingMatch[1].length, 6) as 1 | 2 | 3 | 4 | 5 | 6;
      paragraphs.push(addHeading(headingMatch[2].trim(), level, config));
      continue;
    }

    // 9. Markdown 表格
    if (isMarkdownTableRow(line)) {
      tableBuffer.push(line);
      continue;
    }
    // 如果之前在收集表格但当前行不是表格行，先输出表格
    if (tableBuffer.length > 0) {
      flushTable();
    }

    // 10. 普通段落
    paragraphs.push(addParagraph(line, config));
  }

  // 处理末尾残留状态
  if (state === 'code_block') {
    paragraphs.push(...addCodeBlock(buffer, codeLanguage, config));
  } else if (state === 'mermaid_block') {
    paragraphs.push(...createMermaidFallback(buffer.join('\n'), config));
  }

  flushQuote();
  flushTable();

  return paragraphs;
}

// ---------------------------------------------------------------------------
// Helper: unit conversion
// ---------------------------------------------------------------------------

function cmToTwip(cm: number): number {
  return Math.round(cm * 567);
}

// ---------------------------------------------------------------------------
// Helper: footer / page number
// ---------------------------------------------------------------------------

function buildPageNumber(
  config: PresetConfig,
): { headers: { default: Header } } | { footers: { default: Footer } } | undefined {
  if (!config.page_number.enabled) return undefined;

  const pn = config.page_number;
  const fontObj = { eastAsia: pn.font };
  const children: TextRun[] = [];

  if (pn.format.includes('1')) {
    children.push(new TextRun({
      children: [PageNumber.CURRENT],
      font: fontObj,
      size: ptToHalfPt(pn.size),
    }));
  }

  if (pn.format.includes('/') && pn.format.includes('1') && pn.format.includes('x')) {
    children.push(new TextRun({
      text: '/',
      font: fontObj,
      size: ptToHalfPt(pn.size),
    }));
  }

  if (pn.format.includes('x')) {
    children.push(new TextRun({
      children: [PageNumber.TOTAL_PAGES],
      font: fontObj,
      size: ptToHalfPt(pn.size),
    }));
  }

  const paragraph = new Paragraph({
    alignment: parseAlignment(pn.align ?? 'center'),
    children,
  });

  if (pn.position === 'header') {
    return {
      headers: {
        default: new Header({ children: [paragraph] }),
      },
    };
  }

  return {
    footers: {
      default: new Footer({ children: [paragraph] }),
    },
  };
}

// ---------------------------------------------------------------------------
// Helper: image utilities
// ---------------------------------------------------------------------------

/** 从文件路径提取扩展名（小写，无点） */
function extractExtension(path: string): string {
  const match = path.match(/\.([a-z]{2,4})$/i);
  return match ? match[1].toLowerCase() : '';
}

/** MIME 子类型 → docx ImageRun type */
function mimeToDocxType(mimeSub: string): 'jpg' | 'png' | 'gif' | 'bmp' {
  if (mimeSub === 'jpeg' || mimeSub === 'jpg') return 'jpg';
  if (mimeSub === 'gif') return 'gif';
  if (mimeSub === 'bmp') return 'bmp';
  // 默认 png（覆盖 png、svg+xml 等不支持的类型）
  return 'png';
}

/** 文件扩展名 → docx ImageRun type，默认 png */
function extToDocxType(ext: string): 'jpg' | 'png' | 'gif' | 'bmp' {
  if (ext === 'jpg' || ext === 'jpeg') return 'jpg';
  if (ext === 'gif') return 'gif';
  if (ext === 'bmp') return 'bmp';
  return 'png';
}

/** 图片尺寸（像素），宽高可能为 0 表示未知 */
interface ImageDimensions {
  width: number;
  height: number;
}

/**
 * 从图片二进制头部解析原始宽高。
 * 支持 JPEG（SOF0/SOF2 标记）和 PNG（IHDR 块）。
 * 其他格式或解析失败时返回 { width: 0, height: 0 }。
 */
function parseImageDimensions(
  data: Uint8Array,
): ImageDimensions {
  try {
    const buf = data.buffer;

    // PNG: 前 8 字节签名，然后 4 字节长度 + 4 字节 "IHDR"
    if (data[0] === 0x89 && data[1] === 0x50) {
      // PNG signature: 89 50 4E 47
      const view = new DataView(buf, data.byteOffset, data.byteLength);
      // IHDR 数据从偏移 16 开始（8 签名 + 4 长度 + 4 类型 = 16）
      const w = view.getUint32(16, false); // big-endian
      const h = view.getUint32(20, false);
      if (w > 0 && h > 0) return { width: w, height: h };
    }

    // JPEG: 查找 SOF0 (FF C0) 或 SOF2 (FF C2) 标记
    if (data[0] === 0xff && data[1] === 0xd8) {
      let offset = 2;
      const view = new DataView(buf, data.byteOffset, data.byteLength);
      while (offset < data.length - 9) {
        if (data[offset] !== 0xff) break;
        const marker = data[offset + 1];
        // SOF0 = 0xC0, SOF2 = 0xC2
        if (marker === 0xc0 || marker === 0xc2) {
          const h = view.getUint16(offset + 5, false);
          const w = view.getUint16(offset + 7, false);
          if (w > 0 && h > 0) return { width: w, height: h };
        }
        // 跳到下一个标记（长度字段在 marker 后 2 字节）
        if (offset + 3 >= data.length) break;
        const segLen = view.getUint16(offset + 2, false);
        offset += 2 + segLen;
      }
    }

    // GIF: 宽高在头部的第 6-9 字节（little-endian）
    if (data[0] === 0x47 && data[1] === 0x49 && data[2] === 0x46) {
      const view = new DataView(buf, data.byteOffset, data.byteLength);
      const w = view.getUint16(6, true);
      const h = view.getUint16(8, true);
      if (w > 0 && h > 0) return { width: w, height: h };
    }

    // BMP: 宽高在头部的第 18-25 字节
    if (data[0] === 0x42 && data[1] === 0x4d) {
      const view = new DataView(buf, data.byteOffset, data.byteLength);
      const w = view.getInt32(18, true);
      const h = Math.abs(view.getInt32(22, true));
      if (w > 0 && h > 0) return { width: w, height: h };
    }
  } catch {
    // 解析失败，忽略
  }

  return { width: 0, height: 0 };
}

/**
 * 根据 config.image 约束计算最终输出像素尺寸。
 *
 * - 如果原始尺寸已知，按比例缩放到 max_width_cm 之内
 * - 如果原始尺寸未知，使用 max_width_cm 作为宽度，按 4:3 比例估算高度
 */
function calculateImageSize(
  dimensions: ImageDimensions,
  config: PresetConfig,
): { width: number; height: number } {
  const ic = config.image;
  const availableWidthCm = Math.max(1, config.page.width - config.page.margin_left - config.page.margin_right);
  const targetDisplayCm = Math.min(availableWidthCm * ic.display_ratio, ic.max_width_cm);
  const maxWidthPx = Math.round(targetDisplayCm * ic.target_dpi / 2.54);

  if (dimensions.width > 0 && dimensions.height > 0) {
    const scale = Math.min(1, maxWidthPx / dimensions.width);
    return {
      width: Math.round(dimensions.width * scale),
      height: Math.round(dimensions.height * scale),
    };
  }

  // 尺寸未知：使用预设目标显示宽度，4:3 比例
  return {
    width: maxWidthPx,
    height: Math.round(maxWidthPx * 3 / 4),
  };
}

// ---------------------------------------------------------------------------
// Element builders
// ---------------------------------------------------------------------------

function addHeading(
  text: string,
  level: 1 | 2 | 3 | 4 | 5 | 6,
  config: PresetConfig,
): Paragraph {
  const headingKey = `level${level}` as keyof typeof config.titles;
  const hc = config.titles[headingKey];

  const headingLevelMap: Record<number, (typeof HeadingLevel)[keyof typeof HeadingLevel]> = {
    1: HeadingLevel.HEADING_1,
    2: HeadingLevel.HEADING_2,
    3: HeadingLevel.HEADING_3,
    4: HeadingLevel.HEADING_4,
    5: HeadingLevel.HEADING_5,
    6: HeadingLevel.HEADING_6,
  };

  const headingIndent =
    (hc.indent && hc.indent > 0)
      ? hc.indent * config.fonts.default.size * 20
      : undefined;
  const styleName = getMarkdownStyleName(config, `heading${level}` as keyof NonNullable<PresetConfig['markdown_mapping']>);
  const style = getStyle(config, styleName);
  const firstLineIndent =
    style?.first_line_indent && style.first_line_indent > 0
      ? style.first_line_indent * (style.size ?? config.fonts.default.size) * 20
      : headingIndent;
  const leftIndent =
    style?.left_indent && style.left_indent > 0
      ? ptToTwip(style.left_indent)
      : undefined;

  return new Paragraph({
    heading: headingLevelMap[level],
    alignment: parseAlignment(style?.align ?? hc.align),
    spacing: {
      before: (style?.space_before ?? hc.space_before) * 20,
      after: (style?.space_after ?? hc.space_after) * 20,
      line: (style?.line_spacing ?? hc.line_spacing ?? config.paragraph.line_spacing) * 240,
    },
    indent: firstLineIndent || leftIndent ? { firstLine: firstLineIndent, left: leftIndent } : undefined,
    shading: style?.background_color ? { type: 'clear', fill: style.background_color } : undefined,
    children: createFormattedRuns(text, config, { titleLevel: level, styleName }),
  });
}

function addParagraph(text: string, config: PresetConfig): Paragraph {
  const pc = config.paragraph;
  const styleName = getMarkdownStyleName(config, 'paragraph');
  const style = getStyle(config, styleName);

  // 首行缩进：first_line_indent 表示"字符数"
  // 近似公式：字符数 × 字号(pt) × 20 = twips
  const firstLineIndentValue = style?.first_line_indent ?? pc.first_line_indent;
  const firstLineIndent =
    firstLineIndentValue > 0
      ? firstLineIndentValue * (style?.size ?? config.fonts.default.size) * 20
      : undefined;
  const leftIndent =
    style?.left_indent && style.left_indent > 0
      ? ptToTwip(style.left_indent)
      : undefined;

  return new Paragraph({
    alignment: parseAlignment(style?.align ?? pc.align),
    spacing: {
      before: style?.space_before !== undefined ? style.space_before * 20 : undefined,
      after: style?.space_after !== undefined ? style.space_after * 20 : undefined,
      line: (style?.line_spacing ?? pc.line_spacing) * 240,
    },
    indent: firstLineIndent || leftIndent ? { firstLine: firstLineIndent, left: leftIndent } : undefined,
    shading: style?.background_color ? { type: 'clear', fill: style.background_color } : undefined,
    children: createFormattedRuns(text, config, { styleName }),
  });
}

function addBulletList(line: string, config: PresetConfig): Paragraph {
  const text = line.replace(/^[-*+]\s+/, '');
  const marker = config.lists.bullet.marker;
  const styleName = getMarkdownStyleName(config, 'list');
  const style = getStyle(config, styleName);
  const font = mergeStyleFont(config.fonts.default, style);
  const indent = style?.left_indent ?? config.lists.bullet.indent;

  return new Paragraph({
    spacing: { line: (style?.line_spacing ?? config.paragraph.line_spacing) * 240 },
    indent: { left: ptToTwip(indent) },
    shading: style?.background_color ? { type: 'clear', fill: style.background_color } : undefined,
    children: [
      new TextRun({
        text: `${marker} `,
        font: {
          eastAsia: font.name,
          ascii: font.ascii,
        },
        size: ptToHalfPt(font.size),
        color: font.color,
      }),
      ...createFormattedRuns(text, config, { styleName }),
    ],
  });
}

function addNumberedList(line: string, config: PresetConfig): Paragraph {
  const match = line.match(/^(\d+[.)])\s+(.+)$/);
  const prefix = match ? match[1] : '';
  const text = match ? match[2] : line;
  const styleName = getMarkdownStyleName(config, 'list');
  const style = getStyle(config, styleName);
  const font = mergeStyleFont(config.fonts.default, style);
  const indent = style?.left_indent ?? config.lists.numbered.indent;

  return new Paragraph({
    spacing: { line: (style?.line_spacing ?? config.paragraph.line_spacing) * 240 },
    indent: { left: ptToTwip(indent) },
    shading: style?.background_color ? { type: 'clear', fill: style.background_color } : undefined,
    children: [
      new TextRun({
        text: `${prefix} `,
        font: {
          eastAsia: font.name,
          ascii: font.ascii,
        },
        size: ptToHalfPt(font.size),
        color: font.color,
      }),
      ...createFormattedRuns(text, config, { styleName }),
    ],
  });
}

function addTaskList(line: string, config: PresetConfig): Paragraph {
  const match = line.match(/^[-*+]\s+\[([xX ])\]\s+(.+)$/);
  if (!match) return addParagraph(line, config);

  const checked = match[1].toLowerCase() === 'x';
  const text = match[2];
  const symbol = checked
    ? config.lists.task.checked
    : config.lists.task.unchecked;
  const styleName = getMarkdownStyleName(config, 'list');
  const style = getStyle(config, styleName);
  const font = mergeStyleFont(config.fonts.default, style);
  const indent = style?.left_indent ?? config.lists.bullet.indent;

  return new Paragraph({
    spacing: { line: (style?.line_spacing ?? config.paragraph.line_spacing) * 240 },
    indent: { left: ptToTwip(indent) },
    shading: style?.background_color ? { type: 'clear', fill: style.background_color } : undefined,
    children: [
      new TextRun({
        text: `${symbol} `,
        font: {
          eastAsia: font.name,
          ascii: font.ascii,
        },
        size: ptToHalfPt(font.size),
        color: font.color,
      }),
      ...createFormattedRuns(text, config, { styleName }),
    ],
  });
}

function addQuote(text: string, config: PresetConfig): Paragraph {
  const qc = config.quote;
  const styleName = getMarkdownStyleName(config, 'blockquote') ?? getMarkdownStyleName(config, 'quote');
  const style = getStyle(config, styleName);

  return new Paragraph({
    spacing: { line: (style?.line_spacing ?? qc.line_spacing) * 240 },
    indent: { left: ptToTwip(style?.left_indent ?? qc.left_indent) },
    shading: { type: 'clear', fill: style?.background_color ?? qc.background_color },
    children: createFormattedRuns(text, config, { isQuote: true, styleName }),
  });
}

function addHorizontalRule(config: PresetConfig): Paragraph {
  const hr = config.horizontal_rule;
  const style = getMarkdownStyle(config, 'horizontal_rule');
  const font = mergeStyleFont({
    name: hr.font,
    ascii: hr.font,
    size: hr.size,
    color: hr.color,
  }, style);

  return new Paragraph({
    alignment: parseAlignment(style?.align ?? hr.alignment),
    spacing: { before: 120, after: 120 },
    shading: style?.background_color ? { type: 'clear', fill: style.background_color } : undefined,
    children: [
      new TextRun({
        text: hr.character.repeat(hr.repeat_count),
        font: { eastAsia: font.name, ascii: font.ascii },
        size: ptToHalfPt(font.size),
        color: font.color,
        bold: style?.bold || undefined,
        italics: style?.italic || undefined,
        underline: style?.underline ? {} : undefined,
        strike: style?.strikethrough || undefined,
      }),
    ],
  });
}

function addCodeBlock(
  lines: string[],
  language: string,
  config: PresetConfig,
): Paragraph[] {
  return createCodeFallback(lines.join('\n'), language, config);
}

async function addImage(
  url: string,
  alt: string,
  config: PresetConfig,
  docPath?: string,
  pendingExport?: WordPendingExport,
): Promise<Paragraph[]> {
  // blob 是内存对象标识，不是磁盘路径。失效的内存图片不应默默生成不完整的 Word。
  const pending = /^blob:/i.test(url) ? getWordPendingImage(url, pendingExport?.images) : undefined;
  if (pending) alt = alt.replace(/（待落盘）$/u, '');
  const caption = createImageCaption(alt, config);
  // 创建文本占位符（降级方案）
  const createPlaceholder = (): Paragraph =>
    new Paragraph({
      spacing: { before: 80, after: 80 },
      children: [
        new TextRun({
          text: `[图片: ${alt}]`,
          italics: true,
          color: '888888',
          font: {
            eastAsia: config.fonts.default.name,
            ascii: config.fonts.default.ascii,
          },
          size: ptToHalfPt(config.fonts.default.size),
        }),
      ],
    });

  // HTTP/HTTPS URL：受 CSP 限制，使用占位符
  if (/^https?:\/\//i.test(url)) {
    return [createPlaceholder(), ...caption];
  }

  try {
    let data: Uint8Array;
    let imageType: 'jpg' | 'png' | 'gif' | 'bmp';

    // Data URI：解析 base64 数据
    const dataUriMatch = url.match(/^data:image\/([a-z+]+);base64,(.+)$/i);
    if (pending) {
      data = pending.bytes;
      imageType = pending.type;
    } else if (dataUriMatch) {
      const mimeSub = dataUriMatch[1].toLowerCase();
      imageType = mimeToDocxType(mimeSub);
      const base64 = dataUriMatch[2];
      const binary = atob(base64);
      data = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        data[i] = binary.charCodeAt(i);
      }
    } else {
      // 推断图片类型
      const ext = extractExtension(url);
      imageType = extToDocxType(ext);

      // 解析路径：支持相对路径（以 ./ 开头的）。ISS-201 review MAJOR-2:
      // read_presentation_resource 强制绝对路径,相对 url 需按文档目录解析;
      // 无文档上下文(浏览器/vitest)时维持原样由调用方兜底。
      const stripped = url.startsWith('./') ? url.slice(2) : url;
      // ISS-194/DEC-140:落盘图片路径常含 %20 等百分号编码,读盘前解码
      // (与 htmlPresentationService.decodeResourcePath 同语义;编码不存在时
      // decodeURIComponent 原样返回)。
      let decoded = stripped;
      try {
        decoded = decodeURIComponent(stripped);
      } catch {
        // 含悬空 % 的畸形路径按原样尝试,由后续白名单/黑名单拒绝
      }
      let filePath = decoded;
      if (docPath && !/^([A-Za-z]:[\\/]|\/)/.test(decoded)) {
        const dir = docPath.replaceAll('\\', '/').slice(0, docPath.replaceAll('\\', '/').lastIndexOf('/') + 1);
        filePath = dir + decoded;
      }

      // ISS-201：本地图片字节走受控 Rust 命令（媒体扩展名白名单 + denied-root
      // 黑名单 + canonicalize 防逃逸），不再依赖 fs 插件宽泛 allow-*。
      const { invoke } = await import('@tauri-apps/api/core');
      const raw = await invoke<ArrayBuffer | Uint8Array | number[]>('read_presentation_resource', { path: filePath });
      if (raw instanceof Uint8Array) {
        data = raw;
      } else if (raw instanceof ArrayBuffer) {
        data = new Uint8Array(raw);
      } else {
        data = new Uint8Array(raw);
      }
    }

    // 解析原始图片尺寸（像素）
    const dimensions = parseImageDimensions(data);

    // 计算输出尺寸：按 config.image 约束缩放
    const { width: pixelWidth, height: pixelHeight } = calculateImageSize(
      dimensions,
      config,
    );

    return [
      new Paragraph({
        alignment: AlignmentType.CENTER,
        spacing: { before: 80, after: 80 },
        children: [
          new ImageRun({
            type: imageType,
            data,
            transformation: {
              width: pixelWidth,
              height: pixelHeight,
            },
            altText: {
              name: alt || 'image',
              description: alt,
            },
          }),
        ],
      }),
      ...caption,
    ];
  } catch {
    if (pending) throw new PendingWordImageError('invalid');
    // 读取或解析失败时优雅降级为文本占位符
    return [createPlaceholder(), ...caption];
  }
}

function createImageCaption(alt: string, config: PresetConfig): Paragraph[] {
  if (!config.image.show_caption || !alt.trim()) return [];
  const style = getMarkdownStyle(config, 'image_caption');
  const font = mergeStyleFont({
    ...config.fonts.default,
    size: Math.max(8, config.fonts.default.size - 2),
    color: config.fonts.default.color ?? '666666',
  }, style);
  return [
    new Paragraph({
      alignment: parseAlignment(style?.align ?? 'center'),
      spacing: { after: 80 },
      children: [
        new TextRun({
          text: alt.trim(),
          font: {
            eastAsia: font.name,
            ascii: font.ascii,
          },
          size: ptToHalfPt(font.size),
          color: font.color,
          bold: style?.bold || undefined,
          italics: style?.italic || undefined,
          underline: style?.underline ? {} : undefined,
          strike: style?.strikethrough || undefined,
        }),
      ],
    }),
  ];
}
