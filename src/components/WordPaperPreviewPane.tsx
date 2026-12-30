import { useLocalMediaWarning } from '../hooks/useLocalMediaWarning';
import { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { Check, ChevronDown, FileOutput, X } from 'lucide-react';
import { useSettings } from '../hooks/useSettings';
import { translate } from '../services/i18n';
import { listEnabledExportPresets, setExportPreset } from '../services/settingsService';
import { createWordPreviewArtifact } from '../services/wordPreviewArtifactService';
import { getPreset } from '../services/word/config';
import { getMarkdownStyleName, getStyle } from '../services/word/style-mapping';
import { createWordPreviewStyle } from '../services/wordPreviewStyle';
import type { PresetConfig, PresetId } from '../services/word';
import type { PresetTableFontConfig } from '../services/word/types';
import { resolveLocalImages } from '../services/localImageResolver';
import type { RenderDiagnostic } from '../services/renderCoordinator';
import { MediaPlaceholder } from './MediaPlaceholder';

type WordPaperPreviewPaneProps = {
  source: string;
  previewWidth: number;
  canExport: boolean;
  onExportWord: () => void;
  onClose: () => void;
  filePath?: string;
};

const CSS_PX_PER_CM = 96 / 2.54;
// ISS-166：原 56 预留过多导致纸张缩放后两侧大留白；减到 16（匹配 .word-preview-scroll 左右 padding 8px×2），让纸张尽量占满面板宽度。
const PREVIEW_HORIZONTAL_PADDING = 16;

function useDebouncedValue(value: string, filePath: string | undefined, delay: number) {
  const [debounced, setDebounced] = useState({ value, filePath });

  useEffect(() => {
    const timeout = window.setTimeout(() => setDebounced({ value, filePath }), delay);
    return () => window.clearTimeout(timeout);
  }, [delay, value, filePath]);

  return debounced;
}

/**
 * 把预设的 page_number.format 渲染为预览页脚/页眉的可见文本。
 *
 * ISS-182：预览是 HTML 模拟（DEC-123），无法像 DOCX 那样由 Word 自动填总页数。
 * 因此 `x`（总页数）和 `1/x` 中的总页数用占位 `—` 表示当前页码，真实页码以导出的
 * DOCX 为准。`1` 直接显示当前页码。这是有意的模拟简化，避免两遍分页的复杂度。
 */
// eslint-disable-next-line react-refresh/only-export-components
export function formatPageNumberText(
  format: '1' | 'x' | '1/x',
  pageNumber: number,
): string {
  if (format === 'x') return '—';
  if (format === '1/x') return `${pageNumber} / —`;
  return String(pageNumber);
}

interface MakePageOptions {
  /** 启用页码时的可见文本；不传或空字符串则不渲染页码节点。 */
  pageNumberText?: string;
  /** 页码挂载位置，决定页脚还是页眉。 */
  pageNumberPosition?: 'footer' | 'header';
}

function makePage(
  container: HTMLDivElement,
  pageNumber: number,
  options?: MakePageOptions,
): HTMLDivElement {
  const shell = document.createElement('section');
  shell.className = 'word-page-shell';
  shell.setAttribute('aria-label', `第 ${pageNumber} 页`);

  const label = document.createElement('div');
  label.className = 'word-page-label';
  label.textContent = `第 ${pageNumber} 页`;

  const viewport = document.createElement('div');
  viewport.className = 'word-page-viewport';

  const frame = document.createElement('div');
  frame.className = 'word-page-frame';

  const paper = document.createElement('div');
  paper.className = 'word-paper word-rendered-paper';

  const content = document.createElement('div');
  content.className = 'vditor-reset word-paper-content';

  paper.append(content);

  // ISS-182: 在纸张的页边距区域叠加页码节点（与 word-paper-content 平级，
  // 绝对定位在 padding 区域）。不占用 contentHeightPx 已为它预留的高度。
  const pageText = options?.pageNumberText;
  if (pageText) {
    const pageNumberNode = document.createElement('div');
    pageNumberNode.className = options.pageNumberPosition === 'header'
      ? 'word-paper-header word-paper-page-number'
      : 'word-paper-footer word-paper-page-number';
    pageNumberNode.textContent = pageText;
    paper.append(pageNumberNode);
  }

  frame.append(paper);
  viewport.append(frame);
  shell.append(label, viewport);
  container.append(shell);

  return content;
}

function isTableElement(element: Element): element is HTMLTableElement {
  return element.tagName === 'TABLE';
}

function cssColor(color?: string): string | undefined {
  if (!color) return undefined;
  return color.startsWith('#') ? color : `#${color}`;
}

function appendInlineStyle(element: HTMLElement, declarations: Array<string | undefined>): void {
  const clean = declarations.filter(Boolean);
  if (clean.length === 0) return;

  const existing = element.getAttribute('style')?.trim();
  element.setAttribute('style', [existing, ...clean].filter(Boolean).join('; '));
}

function applyTextStyle(element: HTMLElement, preset: PresetConfig, styleName?: string): void {
  const style = getStyle(preset, styleName);
  if (!style) return;

  appendInlineStyle(element, [
    style.font ? `font-family: "${style.font}", "${style.ascii ?? preset.fonts.default.ascii}", serif` : undefined,
    style.size ? `font-size: ${style.size}pt` : undefined,
    style.color ? `color: ${cssColor(style.color)}` : undefined,
    // ISS-182: 显式区分 bold 的真假。bold:true → 700，bold:false → 400。
    // 此前只在 bold:true 写 700，bold:false 无法覆盖 CSS 变量轨的默认 700。
    style.bold === false ? 'font-weight: 400' : style.bold ? 'font-weight: 700' : undefined,
    style.italic ? 'font-style: italic' : undefined,
    style.underline ? 'text-decoration: underline' : undefined,
    style.strikethrough ? 'text-decoration: line-through' : undefined,
    style.align ? `text-align: ${style.align === 'justify' ? 'justify' : style.align}` : undefined,
    style.line_spacing ? `line-height: ${style.line_spacing}` : undefined,
    style.first_line_indent !== undefined ? `text-indent: ${style.first_line_indent}em` : undefined,
    style.left_indent !== undefined ? `padding-left: ${style.left_indent}pt` : undefined,
    style.space_before !== undefined ? `margin-top: ${style.space_before}pt` : undefined,
    style.space_after !== undefined ? `margin-bottom: ${style.space_after}pt` : undefined,
    style.background_color ? `background-color: ${cssColor(style.background_color)}` : undefined,
  ]);

  if (element instanceof HTMLTableElement && style.table) {
    applyTableStyle(element, style.table);
  }
}

function applyTableStyle(table: HTMLTableElement, tableStyle: NonNullable<PresetConfig['styles']>[string]['table']): void {
  if (!tableStyle) return;

  appendInlineStyle(table, [
    tableStyle.alignment === 'left' ? 'margin-left: 0; margin-right: auto' : undefined,
    tableStyle.alignment === 'center' ? 'margin-left: auto; margin-right: auto' : undefined,
    tableStyle.alignment === 'right' ? 'margin-left: auto; margin-right: 0' : undefined,
  ]);

  const margins = tableStyle.cell_margins;
  const padding = margins
    ? `${margins.top}cm ${margins.right}cm ${margins.bottom}cm ${margins.left}cm`
    : tableStyle.cell_margin !== undefined
      ? `${tableStyle.cell_margin}cm`
      : undefined;
  const border = tableStyle.border_enabled === false
    ? 'none'
    : tableStyle.border_color || tableStyle.border_width
      ? `${tableStyle.border_width ?? 1}px solid ${cssColor(tableStyle.border_color) ?? 'currentColor'}`
      : undefined;

  table.querySelectorAll<HTMLElement>('th, td').forEach((cell) => {
    appendInlineStyle(cell, [
      padding ? `padding: ${padding}` : undefined,
      border ? `border: ${border}` : undefined,
      tableStyle.vertical_align ? `vertical-align: ${tableStyle.vertical_align}` : undefined,
      tableStyle.line_spacing ? `line-height: ${tableStyle.line_spacing}` : undefined,
    ]);
  });

  table.querySelectorAll<HTMLElement>('th').forEach((cell) => {
    appendInlineStyle(cell, [
      ...tableFontDeclarations(tableStyle.header_font),
      tableStyle.header_background_color ? `background-color: ${cssColor(tableStyle.header_background_color)}` : undefined,
    ]);
  });

  table.querySelectorAll<HTMLElement>('td').forEach((cell) => {
    appendInlineStyle(cell, tableFontDeclarations(tableStyle.body_font));
  });

  Array.from(table.tBodies).forEach((tbody) => {
    Array.from(tbody.rows).forEach((row, index) => {
      if (tableStyle.row_height !== undefined) {
        appendInlineStyle(row, [`height: ${tableStyle.row_height}cm`]);
      }
      const fill = index % 2 === 0
        ? tableStyle.row_odd_background_color
        : tableStyle.row_even_background_color;
      if (!fill) return;
      Array.from(row.cells).forEach((cell) => {
        appendInlineStyle(cell, [`background-color: ${cssColor(fill)}`]);
      });
    });
  });
}

function tableFontDeclarations(font?: PresetTableFontConfig): Array<string | undefined> {
  if (!font) return [];
  return [
    font.name || font.font ? `font-family: "${font.name ?? font.font}", "${font.ascii ?? font.name ?? font.font}", serif` : undefined,
    font.size ? `font-size: ${font.size}pt` : undefined,
    font.color ? `color: ${cssColor(font.color)}` : undefined,
  ];
}

function applyMappedPreviewStyles(root: HTMLElement, preset: PresetConfig): void {
  Array.from(root.children).forEach((child) => {
    if (!(child instanceof HTMLElement)) return;
    const tag = child.tagName.toLowerCase();
    if (tag === 'h1') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'heading1'));
    if (tag === 'h2') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'heading2'));
    if (tag === 'h3') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'heading3'));
    if (tag === 'h4') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'heading4'));
    // ISS-181 第二期：H5/H6 内联映射。
    if (tag === 'h5') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'heading5'));
    if (tag === 'h6') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'heading6'));
    if (tag === 'p' && !child.classList.contains('word-image-caption')) {
      applyTextStyle(child, preset, getMarkdownStyleName(preset, 'paragraph'));
    }
    if (tag === 'blockquote') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'blockquote') ?? getMarkdownStyleName(preset, 'quote'));
    if (tag === 'pre') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'code_block'));
    if (tag === 'table') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'table'));
    if (tag === 'hr') applyTextStyle(child, preset, getMarkdownStyleName(preset, 'horizontal_rule'));
  });

  root.querySelectorAll<HTMLElement>('ul, ol').forEach((element) => {
    applyTextStyle(element, preset, getMarkdownStyleName(preset, 'list'));
  });

  root.querySelectorAll<HTMLElement>(':not(pre) > code').forEach((element) => {
    applyTextStyle(element, preset, getMarkdownStyleName(preset, 'inline_code'));
  });

  root.querySelectorAll<HTMLElement>('.word-image-caption').forEach((element) => {
    applyTextStyle(element, preset, getMarkdownStyleName(preset, 'image_caption'));
  });

  Object.entries(preset.html_mapping?.tags ?? {}).forEach(([tag, styleName]) => {
    root.querySelectorAll<HTMLElement>(tag).forEach((element) => applyTextStyle(element, preset, styleName));
  });

  Object.entries(preset.html_mapping?.selectors ?? {}).forEach(([selector, styleName]) => {
    try {
      root.querySelectorAll<HTMLElement>(selector).forEach((element) => applyTextStyle(element, preset, styleName));
    } catch {
      // Imported presets reject invalid selectors; ignore legacy persisted data defensively.
    }
  });
}

function groupTableRowsByRowspan(rows: HTMLTableRowElement[]): HTMLTableRowElement[][] {
  const groups: HTMLTableRowElement[][] = [];
  let index = 0;

  while (index < rows.length) {
    let groupEnd = index;

    for (let cursor = index; cursor <= groupEnd; cursor += 1) {
      Array.from(rows[cursor].cells).forEach((cell) => {
        const end = cell.rowSpan === 0 ? rows.length - 1 : Math.min(rows.length - 1, cursor + cell.rowSpan - 1);
        groupEnd = Math.max(groupEnd, end);
      });
    }

    groups.push(rows.slice(index, groupEnd + 1));
    index = groupEnd + 1;
  }

  return groups;
}

function tablePaginatedRowGroups(table: HTMLTableElement): HTMLTableRowElement[][] {
  const sections = Array.from(table.children).filter((child) => child.tagName === 'TBODY' || child.tagName === 'TFOOT');
  if (sections.length > 0) {
    return sections.flatMap((section) => groupTableRowsByRowspan(Array.from((section as HTMLTableSectionElement).rows)));
  }
  return groupTableRowsByRowspan(Array.from(table.rows).filter((row) => row.parentElement === table));
}

function cloneTableShell(table: HTMLTableElement): HTMLTableElement {
  const clone = table.cloneNode(false) as HTMLTableElement;
  Array.from(table.children).forEach((child) => {
    if (child.tagName === 'COLGROUP' || child.tagName === 'THEAD') clone.append(child.cloneNode(true));
  });
  return clone;
}

// Exported for deterministic unit tests without rendering Vditor.
// eslint-disable-next-line react-refresh/only-export-components
export function applyWordPreviewPresetPostprocess(root: HTMLElement, preset: PresetConfig): void {
  if (preset.image.show_caption) {
    root.querySelectorAll<HTMLImageElement>('img[alt]').forEach((image) => {
      const captionText = image.alt.trim();
      if (!captionText) return;

      const anchor = image.parentElement?.tagName === 'P' && image.parentElement.children.length === 1
        ? image.parentElement
        : image;
      if (anchor.nextElementSibling?.classList.contains('word-image-caption')) return;

      const caption = document.createElement('p');
      caption.className = 'word-image-caption';
      caption.textContent = captionText;
      anchor.after(caption);
    });
  }

  applyMappedPreviewStyles(root, preset);
}

// Exported for deterministic pagination unit tests without rendering Vditor.
// eslint-disable-next-line react-refresh/only-export-components
export function paginateRenderedContent(
  measureContent: HTMLDivElement,
  pagesContainer: HTMLDivElement,
  contentHeight: number,
  /**
   * 可选：给定页码返回该页应显示的页码文本；返回 undefined/空则该页不渲染页码节点。
   * ISS-182：由调用方基于 preset.page_number 构造，分页纯函数本身不依赖 PresetConfig。
   */
  pageNumberBuilder?: (pageNumber: number) => string | undefined,
  /** 可选：页码挂载位置（页脚/页眉），对所有页相同。仅当 builder 生效时有意义。 */
  pageNumberPosition?: 'footer' | 'header',
): RenderDiagnostic[] {
  pagesContainer.replaceChildren();
  // ISS-182：收集分页过程中检测到的「超高块被截断」诊断。当前页只有单个子节点
  // 且仍超高时，该块无法再分页，会被纸张 overflow:hidden 裁掉——记录告警让用户知道
  // 「预览不完整，真实 DOCX 不受影响」（DEC-123 模拟限制）。
  const diagnostics: RenderDiagnostic[] = [];

  const pageOptionsFor = (n: number): MakePageOptions | undefined => {
    if (!pageNumberBuilder) return undefined;
    const text = pageNumberBuilder(n);
    if (!text) return undefined;
    return { pageNumberText: text, pageNumberPosition };
  };

  if (measureContent.children.length === 0) {
    makePage(pagesContainer, 1, pageOptionsFor(1));
    return diagnostics;
  }

  let pageNumber = 1;
  let currentPage = makePage(pagesContainer, pageNumber, pageOptionsFor(pageNumber));

  const moveToNextPage = () => {
    pageNumber += 1;
    currentPage = makePage(pagesContainer, pageNumber, pageOptionsFor(pageNumber));
  };

  const appendTopLevelNode = (child: Element) => {
    const clone = child.cloneNode(true);
    currentPage.append(clone);

    if (currentPage.scrollHeight > contentHeight) {
      if (currentPage.children.length > 1) {
        // 当前页还有其他内容，把这块挪到下一页。
        clone.parentNode?.removeChild(clone);
        moveToNextPage();
        currentPage.append(clone);
      }
      if (currentPage.scrollHeight > contentHeight) {
        diagnostics.push({
          code: 'content-overflow-truncated',
          message: `第 ${pageNumber} 页的「${describeNode(child)}」超过一页可用高度，预览仅显示顶部部分；导出的 Word 会完整保留。`,
        });
      }
    }
  };

  const appendTableByRows = (table: HTMLTableElement) => {
    const rowGroups = tablePaginatedRowGroups(table);
    if (rowGroups.length === 0) {
      appendTopLevelNode(table);
      return;
    }

    let fragmentTable: HTMLTableElement | null = null;
    let fragmentSection: HTMLTableSectionElement | null = null;
    let sourceSection: Element | null = null;

    const ensureFragment = (group: HTMLTableRowElement[]) => {
      if (!fragmentTable) {
        fragmentTable = cloneTableShell(table);
        currentPage.append(fragmentTable);
      }
      const parent = group[0].parentElement;
      if (!fragmentSection || sourceSection !== parent) {
        fragmentSection = parent && /^(TBODY|TFOOT)$/.test(parent.tagName)
          ? parent.cloneNode(false) as HTMLTableSectionElement
          : document.createElement('tbody');
        fragmentTable.append(fragmentSection);
        sourceSection = parent;
      }
      return { table: fragmentTable, section: fragmentSection };
    };

    rowGroups.forEach((group) => {
      const active = ensureFragment(group);
      const clonedRows = group.map((row) => row.cloneNode(true) as HTMLTableRowElement);
      clonedRows.forEach((row) => active.section.append(row));
      if (currentPage.scrollHeight <= contentHeight) return;

      clonedRows.forEach((row) => row.remove());
      const hasRowsBeforeGroup = Array.from(active.table.children).some((child) =>
        (child.tagName === 'TBODY' || child.tagName === 'TFOOT') && (child as HTMLTableSectionElement).rows.length > 0);
      const hasOtherContentOnPage = Array.from(currentPage.children).some((child) => child !== active.table);

      if (hasRowsBeforeGroup || hasOtherContentOnPage) {
        if (active.section.rows.length === 0) active.section.remove();
        if (!hasRowsBeforeGroup) active.table.remove();
        moveToNextPage();
        fragmentTable = null;
        fragmentSection = null;
        sourceSection = null;
        const next = ensureFragment(group);
        clonedRows.forEach((row) => next.section.append(row));
      } else {
        clonedRows.forEach((row) => active.section.append(row));
      }

      if (currentPage.scrollHeight > contentHeight) {
        diagnostics.push({
          code: 'content-overflow-truncated',
          message: `第 ${pageNumber} 页的表格行组超过一页可用高度，预览仅显示顶部部分；导出的 Word 会完整保留。`,
        });
      }
    });
  };

  Array.from(measureContent.children).forEach((child) => {
    if (isTableElement(child)) {
      appendTableByRows(child);
      return;
    }

    appendTopLevelNode(child);
  });

  return diagnostics;
}

/**
 * ISS-182：为分页诊断生成一个简短、可读的节点描述（标签名 + 首段文本片段），
 * 帮助用户定位是哪个块被截断。
 */
function describeNode(node: Element): string {
  const tag = node.tagName.toLowerCase();
  // 取首个文本片段作为标识，截断到 20 字符避免诊断过长。
  const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 20);
  return text ? `<${tag}> “${text}”` : `<${tag}>`;
}

export function WordPaperPreviewPane({
  source,
  previewWidth,
  canExport,
  onExportWord,
  onClose,
  filePath,
}: WordPaperPreviewPaneProps) {
  const measureRef = useRef<HTMLDivElement>(null);
  const localMediaWarning = useLocalMediaWarning(measureRef, filePath);
  const pagesRef = useRef<HTMLDivElement>(null);
  const presetPickerRef = useRef<HTMLDivElement>(null);
  const presetListboxRef = useRef<HTMLDivElement>(null);
  const presetListboxId = useId();
  const settings = useSettings();
  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);
  const [isPresetPickerOpen, setIsPresetPickerOpen] = useState(false);
  const [activePresetId, setActivePresetId] = useState<PresetId>(settings.exportPresetId);
  const [diagnostics, setDiagnostics] = useState<RenderDiagnostic[]>([]);
  const debounced = useDebouncedValue(source, filePath, 260);
  const deferred = useDeferredValue(debounced);
  const deferredSource = deferred.filePath === filePath ? deferred.value : source;

  /* ISS-150: auto-collapse the Word preview panel when the viewport is too
     narrow to host both the 480px main editor and the 360px right panel
     together. The CSS layout (`.right-panel-open .editor-pane { min-width:
     480px }` and the right-panel `clamp()`) makes sure the main editor never
     gets squeezed below the readable line length, but if the right panel is
     forced open at a narrow viewport the only way to keep that promise is to
     close this side panel — the user can still reopen it once the window
     grows back. */
  useEffect(() => {
    const MIN_VIEWPORT = 850;
    const handleResize = () => {
      if (window.innerWidth < MIN_VIEWPORT) {
        onClose();
      }
    };
    handleResize();
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, [onClose]);

  const preset = useMemo(
    () => getPreset(settings.exportPresetId, settings.customExportPresets),
    [settings.customExportPresets, settings.exportPresetId],
  );
  const presets = useMemo(
    () => listEnabledExportPresets(settings),
    [settings],
  );
  const selectedPresetInfo = useMemo(
    () => presets.find((item) => item.id === settings.exportPresetId) ?? presets[0],
    [presets, settings.exportPresetId],
  );
  const activeListPresetId = useMemo(
    () => presets.some((item) => item.id === activePresetId) ? activePresetId : settings.exportPresetId,
    [activePresetId, presets, settings.exportPresetId],
  );
  const contentHeightPx = useMemo(
    () => {
      // ISS-182: 启用页码时，为页脚/页眉节点预留高度，避免正文与页码重叠。
      // 预留 = 页码字号（pt→px）+ 少量上下间距。不启用时不预留，保持原行为。
      const base = (preset.page.height - preset.page.margin_top - preset.page.margin_bottom) * CSS_PX_PER_CM;
      if (!preset.page_number.enabled) {
        return Math.max(120, base);
      }
      const pageNumberReserved = preset.page_number.size * (96 / 72) + 6;
      return Math.max(120, base - pageNumberReserved);
    },
    [preset],
  );
  const style = useMemo(() => {
    const pageWidthPx = preset.page.width * CSS_PX_PER_CM;
    const pageHeightPx = preset.page.height * CSS_PX_PER_CM;
    const availableWidth = Math.max(320, previewWidth - PREVIEW_HORIZONTAL_PADDING);
    const scale = Math.min(1, Math.max(0.42, availableWidth / pageWidthPx));
    return {
      ...createWordPreviewStyle(preset),
      '--word-preview-scale': scale.toFixed(3),
      '--word-page-width-px': `${pageWidthPx}px`,
      '--word-page-height-px': `${pageHeightPx}px`,
      '--word-page-scaled-width': `${pageWidthPx * scale}px`,
      '--word-page-scaled-height': `${pageHeightPx * scale}px`,
      '--word-page-content-height': `${contentHeightPx}px`,
    };
  }, [contentHeightPx, preset, previewWidth]);

  useEffect(() => {
    if (!isPresetPickerOpen) return;

    presetListboxRef.current?.focus();

    const handlePointerDown = (event: PointerEvent) => {
      if (presetPickerRef.current?.contains(event.target as Node)) return;
      setIsPresetPickerOpen(false);
    };

    window.addEventListener('pointerdown', handlePointerDown);
    return () => window.removeEventListener('pointerdown', handlePointerDown);
  }, [isPresetPickerOpen]);

  useEffect(() => {
    const measureEl = measureRef.current;
    const pagesEl = pagesRef.current;
    if (!measureEl || !pagesEl) return;

    // ISS-182: 页码 builder。启用时按 format 渲染当前页码文本，否则返回 undefined。
    const pageNumberConfig = preset.page_number;
    const buildPageNumberText = pageNumberConfig.enabled
      ? (n: number) => formatPageNumberText(pageNumberConfig.format, n)
      : undefined;

    if (deferredSource.trim() === '') {
      measureEl.replaceChildren();
      pagesEl.replaceChildren();
      makePage(pagesEl, 1, buildPageNumberText ? { pageNumberText: buildPageNumberText(1), pageNumberPosition: pageNumberConfig.position } : undefined);
      return;
    }

    let cancelled = false;
    measureEl.replaceChildren();
    pagesEl.replaceChildren();
    makePage(pagesEl, 1, buildPageNumberText ? { pageNumberText: buildPageNumberText(1), pageNumberPosition: pageNumberConfig.position } : undefined);

    void createWordPreviewArtifact(deferredSource).then(async (artifact) => {
      if (cancelled || !measureRef.current || !pagesRef.current) return;

      // 过滤掉 aborted（用户主动取消）与 generation-superseded
      // （已被新 generation 取代），避免占位闪烁。
      const visibleDiagnostics = artifact.diagnostics.filter(
        (d) => d.code !== 'aborted' && d.code !== 'generation-superseded',
      );

      measureRef.current.innerHTML = artifact.html;
      await resolveLocalImages(measureRef.current, filePath);
      if (cancelled || !measureRef.current || !pagesRef.current) return;
      applyWordPreviewPresetPostprocess(measureRef.current, preset);
      setDiagnostics(visibleDiagnostics);
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          if (cancelled || !measureRef.current || !pagesRef.current) return;
          // ISS-182：分页纯函数现在返回「超高块被截断」诊断；与富媒体诊断合并后显示。
          const paginationDiagnostics = paginateRenderedContent(
            measureRef.current,
            pagesRef.current,
            contentHeightPx,
            buildPageNumberText,
            pageNumberConfig.position,
          );
          if (paginationDiagnostics.length > 0) {
            setDiagnostics([...visibleDiagnostics, ...paginationDiagnostics]);
          }
        });
      });
    }).catch(() => {
      if (cancelled || !pagesRef.current) return;
      pagesRef.current.replaceChildren();
      makePage(pagesRef.current, 1, buildPageNumberText ? { pageNumberText: buildPageNumberText(1), pageNumberPosition: pageNumberConfig.position } : undefined);
      setDiagnostics([]);
    });

    return () => {
      cancelled = true;
    };
  }, [contentHeightPx, deferredSource, filePath, preset]);

  const selectPreset = (id: PresetId) => {
    setExportPreset(id);
    setIsPresetPickerOpen(false);
  };

  const moveActivePreset = (direction: 1 | -1) => {
    if (presets.length === 0) return;
    const currentIndex = Math.max(0, presets.findIndex((item) => item.id === activeListPresetId));
    const nextIndex = (currentIndex + direction + presets.length) % presets.length;
    setActivePresetId(presets[nextIndex].id);
  };

  const handlePresetButtonKeyDown = (event: React.KeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      setIsPresetPickerOpen(true);
      moveActivePreset(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      setActivePresetId(settings.exportPresetId);
      setIsPresetPickerOpen((open) => !open);
    }
  };

  const handlePresetListKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault();
      moveActivePreset(event.key === 'ArrowDown' ? 1 : -1);
      return;
    }

    if (event.key === 'Enter' || event.key === ' ') {
      event.preventDefault();
      selectPreset(activeListPresetId);
      return;
    }

    if (event.key === 'Escape') {
      event.preventDefault();
      setIsPresetPickerOpen(false);
    }
  };

  return (
    <aside className="word-preview-panel" aria-label={t('wordPreviewAria')}>
      {localMediaWarning && <div role="status">{localMediaWarning}</div>}
      <div className="word-preview-header">
        <div className="word-preview-preset-picker" ref={presetPickerRef}>
          <button
            type="button"
            className="word-preview-preset-button"
            aria-label={t('wordPresetAria')}
            aria-haspopup="listbox"
            aria-expanded={isPresetPickerOpen}
            aria-controls={presetListboxId}
            onClick={() => {
              setActivePresetId(settings.exportPresetId);
              setIsPresetPickerOpen((open) => !open);
            }}
            onKeyDown={handlePresetButtonKeyDown}
          >
            <span className="word-preview-preset-current">
              <span className="word-preview-preset-name">{selectedPresetInfo?.name ?? preset.name}</span>
              <span className="word-preview-preset-source">
                {selectedPresetInfo?.source === 'custom' ? t('customPreset') : t('builtInPreset')}
              </span>
            </span>
            <ChevronDown size={14} aria-hidden="true" />
          </button>
          {isPresetPickerOpen && (
            <div
              id={presetListboxId}
              ref={presetListboxRef}
              className="word-preview-preset-popover"
              role="listbox"
              tabIndex={-1}
              aria-label={t('wordPresetListAria')}
              aria-activedescendant={`${presetListboxId}-${activeListPresetId}`}
              onKeyDown={handlePresetListKeyDown}
            >
              {presets.map((item) => {
                const isSelected = item.id === settings.exportPresetId;
                const isActive = item.id === activeListPresetId;
                return (
                  <button
                    key={item.id}
                    id={`${presetListboxId}-${item.id}`}
                    type="button"
                    role="option"
                    aria-selected={isSelected}
                    className={`word-preview-preset-option${isSelected ? ' selected' : ''}${isActive ? ' active' : ''}`}
                    onMouseEnter={() => setActivePresetId(item.id)}
                    onClick={() => selectPreset(item.id)}
                  >
                    <span className="word-preview-preset-option-text">
                      <span className="word-preview-preset-option-name">{item.name}</span>
                      <span className="word-preview-preset-option-desc">
                        {item.source === 'custom' ? `${t('customPreset')} · ` : `${t('builtInPreset')} · `}
                        {item.description}
                      </span>
                    </span>
                    {isSelected && <Check size={14} aria-hidden="true" />}
                  </button>
                );
              })}
            </div>
          )}
        </div>
        <button
          type="button"
          className="word-preview-export-button"
          onClick={onExportWord}
          disabled={!canExport}
          title={t('exportWordTitle')}
          aria-label={t('exportWordLabel')}
        >
          <FileOutput size={15} />
          {t('exportWordLabel')}
        </button>
        <button type="button" className="word-preview-close-button" onClick={onClose} title={t('closePreviewTitle')} aria-label={t('closePreviewLabel')}>
          <X size={15} />
        </button>
      </div>
      <div className="word-preview-scroll">
        {diagnostics.length > 0 && (
          <div className="word-preview-diagnostics" data-testid="word-preview-diagnostics">
            {diagnostics.map((d, i) => (
              <MediaPlaceholder
                key={`${d.code}-${d.blockIndex ?? i}`}
                code={d.code}
                message={d.message}
                lang={d.language}
                details={{ ...d, surface: 'word' }}
                surface="word"
              />
            ))}
          </div>
        )}
        <div className="word-preview-stage" style={style as React.CSSProperties}>
          <div ref={pagesRef} className="word-preview-pages" />
          <div className="word-preview-measure word-paper" aria-hidden="true">
            <div ref={measureRef} className="vditor-reset word-paper-content" />
          </div>
        </div>
      </div>
    </aside>
  );
}
