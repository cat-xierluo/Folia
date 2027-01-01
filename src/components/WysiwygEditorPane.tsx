import { useLocalMediaWarning } from '../hooks/useLocalMediaWarning';
import { useCallback, useEffect, useMemo, useRef, useState, type RefObject } from 'react';
import { flushSync } from 'react-dom';
import { MediaPlaceholder } from './MediaPlaceholder';
import { attachCodeBlockCopy, type CodeCopyLabels } from '../services/codeBlockCopyService';
import type { RenderDiagnostic } from '../services/renderCoordinator';
import { VDITOR_PREVIEW_I18N } from '../services/vditorPreviewConfig';
import {
  classifyHtmlTableBlocks,
  replaceHtmlTableBlock as serviceReplaceHtmlTableBlock,
  type HtmlTableBlock,
} from '../services/htmlTableBlockService';
import { useSettings } from '../hooks/useSettings';
import { translate } from '../services/i18n';
import { resolveLocalImages } from '../services/localImageResolver';
import {
  applyLazyLoadingToRemoteImages,
  retryRemoteImageByUrl,
  watchRemoteImages,
} from '../services/remoteImageLoadService';
import { classifyDocumentLink, openExternalUrl, resolveRelativeDocumentPath } from '../services/urlOpener';
import { diagnosticLog } from '../services/diagnosticLog';
import { repairSplitWrapperHtmlIrPreviews, repairSvgIrPreviewsFromMarkdown, sanitizeVditorIrHtml } from '../services/vditorIrSanitizeService';
import { useImageAssetStore } from '../context/useImageAssetStore';
import {
  pickImageFiles,
  registerImageAssetFromFile,
} from '../services/mediaInsertionService';
import { applyWithSuppression } from '../services/dirtySuppression';
import type { EditorHistoryApi } from '../types/editor';
import { installCjkStrongIrCompatibility, renderCjkStrongInIr } from '../services/cjkStrongCompatibility';
import { installHeadingInputBoundary } from '../services/headingInputBoundary';

type WysiwygEditorPaneProps = {
  source: string;
  documentId?: string;
  onChange: (value: string) => void;
  /** 只接收编辑面产生的输入，和程序性 setValue 回调分开。 */
  onUserInput?: (value: string) => void;
  flushInputRef?: RefObject<(() => void) | null>;
  onViewComplexTable?: (block: HtmlTableBlock, anchor: HTMLElement) => void;
  filePath?: string;
  /** ISS-228：编辑器就绪时上报撤销/重做 API，卸载/销毁时上报 null。
   *  外壳（AppLayout → Toolbar）据此启用工具栏撤销/重做按钮。 */
  onHistoryApiChange?: (api: EditorHistoryApi | null) => void;
  /** 相对 Markdown 链接的应用内打开回调（外壳接线后启用；未接线时拦截不送系统）。 */
  onOpenRelativeDocument?: (path: string) => void;
};

/** ISS-228：Vditor 3.11 的统一 Undo 类（undo/redo/栈）未随 dist 分发类型
 *  声明，这里按运行时形状访问——与 Vditor 内置工具栏 undo/redo 按钮及
 *  ⌘Z 快捷键处理走同一调用路径（vditor.undo.undo(vditor)）。 */
function createVditorHistoryApi(editor: import('vditor').default): EditorHistoryApi {
  const internal = editor.vditor as unknown as {
    undo?: { undo: (vditor: unknown) => void; redo: (vditor: unknown) => void };
  };
  return {
    undo: () => internal.undo?.undo(editor.vditor),
    redo: () => internal.undo?.redo(editor.vditor),
  };
}

// 复用 IR 模式展开 → 自动折叠的"停顿"延迟（ISS-151）
// Vditor IR 默认在编辑时让 `**` / `*` 等 marker 始终可见（vditor-ir__node--expand），
// 用户视角下加粗 / 斜体看上去未生效。监听 keydown 重置定时器，输入停顿后强制折叠。
const IR_MARKER_COLLAPSE_DELAY_MS = 220;
const FOLIA_LOCKED_ATTR = 'data-folia-locked';
const FOLIA_LOCKED_VALUE = 'table';
const FOLIA_TRIGGER_ATTR = 'data-folia-viewer-bound';
const ICON_SIZE = 14;
const ICON_STROKE_WIDTH = 1.6;
const LOCAL_MEDIA_NODE_SELECTOR = 'img, source, video, audio, [style*="url("], style';
// ISS-217：banner 最多渲染的图片诊断明细条数。代理黑洞场景 43 张图同时
// 挂起会把 80px/条的占位堆成 3000px+ 的墙，截断为 3 条 + 汇总行。
const MAX_VISIBLE_IMAGE_DIAGNOSTICS = 3;
// 可重试的图片诊断码（远程地址才有重试按钮；本地相对路径的负缓存重试
// 是另一条通路，不在 ISS-217 范围）。
const RETRYABLE_IMAGE_DIAGNOSTIC_CODES = new Set<RenderDiagnostic['code']>([
  'timeout',
  'not-found',
  'decode-failed',
]);

function isRetryableImageDiagnostic(diagnostic: RenderDiagnostic): boolean {
  return (
    diagnostic.src !== undefined &&
    RETRYABLE_IMAGE_DIAGNOSTIC_CODES.has(diagnostic.code) &&
    /^(https?:)?\/\//i.test(diagnostic.src)
  );
}

type EditorPhase = 'loading' | 'ready' | 'error';

function getIrElement(editor: import('vditor').default): HTMLElement | null {
  // vditor.ir 是运行期挂载的 IR 视图容器；通过 unknown 转换避免依赖内部类型
  const vditor = (editor as unknown as { vditor?: { ir?: { element?: HTMLElement } } }).vditor;
  return vditor?.ir?.element ?? null;
}

/**
 * ISS-67：判断本次粘贴是否为「保留源格式」快捷键（Cmd/Ctrl+Shift+V）。
 * 命中时放行 Vditor 默认富文本粘贴；否则按纯文本插入（见 handleTextPaste）。
 * Mac 用 metaKey，其余平台用 ctrlKey，需同时按住 shift。
 *
 * 注：ClipboardEvent 在 lib.dom 里未声明 metaKey/ctrlKey/shiftKey（它们属于
 * KeyboardEvent/MouseEvent），但运行时 paste 事件确实携带这些修饰键属性，
 * 故用窄类型断言读取，避免散落的 any。
 */
function isRichPasteShortcut(event: ClipboardEvent): boolean {
  const mods = event as unknown as { metaKey?: boolean; ctrlKey?: boolean; shiftKey?: boolean };
  const primary = mods.metaKey || mods.ctrlKey;
  return !!primary && !!mods.shiftKey;
}

/**
 * ISS-67：从粘贴事件中取出纯文本。优先取 text/plain；为空时返回 null
 * 表示放行（避免吃掉只有 text/html、无纯文本的剪贴板内容）。
 */
function extractPlainText(event: ClipboardEvent): string | null {
  const dt = event.clipboardData;
  if (!dt) return null;
  // getData 对不存在的 type 返回空串；types 数组更可靠地反映剪贴板内容
  const types = Array.from(dt.types ?? []);
  if (!types.includes('text/plain')) return null;
  const text = dt.getData('text/plain');
  return text.length > 0 ? text : null;
}

/**
 * ISS-107：复制时剔除 Vditor IR 的 markdown marker 文本。
 *
 * 背景：Vditor IR 模式把 `**` / `# ` / `[]()` 等 markdown 语法标记渲染成
 * `.vditor-ir__marker` span，用 `width:0;display:inline-block;overflow:hidden`
 * 视觉隐藏（非 display:none，见 vditor dist/index.css:1523）——DOM 文本 `**`
 * 始终存在。复制时浏览器把选区序列化为 text/plain，Selection/Range.toString()
 * 会把这种「视觉隐藏但非 display:none」的文本带进纯文本，粘贴到外部编辑器残留
 * 字面量 `**`。marker 是否被选区边界覆盖取决于复制瞬间的选区几何（零宽 marker
 * 的边界吸附），故表现为间歇性：同一内容有时得到 `AA`、有时得到 `**AA`。
 *
 * 修法：对当前选区 range.cloneContents() 得到 DocumentFragment，移除其中所有
 * `.vditor-ir__marker`（保留 strong/em/a/code 等语义标签），用清理后 fragment 的
 * textContent 作 text/plain、序列化作 text/html——纯文本干净，富文本保留加粗/
 * 斜体/链接语义，契合「纯文本 fallback 只含可见文字、富格式走 HTML」的期望。
 *
 * 返回 null 表示选区无可见文本，调用方应放行默认 copy。
 */
function serializeSelectionForClipboard(range: Range): { plain: string; html: string } | null {
  const fragment = range.cloneContents();
  // 移除所有 marker：加粗 `**`、斜体 `*/_`、标题 `#`、链接 `[]()`、代码 `` ` `` 等
  fragment.querySelectorAll('.vditor-ir__marker').forEach((marker) => marker.remove());
  const plain = fragment.textContent ?? '';
  if (plain.length === 0) return null;
  // text/html：保留语义标签（strong/em/a/code/...），仅去掉了 marker span。
  // 用临时容器序列化 fragment，避免污染活动 DOM。Vditor 特有的 class/data
  // 属性对外部编辑器无害（被忽略），可接受。
  const doc = range.commonAncestorContainer.ownerDocument ?? document;
  const container = doc.createElement('div');
  container.appendChild(fragment);
  return { plain, html: container.innerHTML };
}

function collapseExpandedMarkers(editor: import('vditor').default | null): void {
  if (!editor) return;
  const ir = getIrElement(editor);
  if (!ir) return;
  ir.querySelectorAll('.vditor-ir__node--expand').forEach((node) => {
    node.classList.remove('vditor-ir__node--expand');
  });
}

const INLINE_MARKER_SELECTOR = [
  '[data-type="strong"]',
  '[data-type="em"]',
  '[data-type="s"]',
  '[data-type="code"]',
].map((selector) => `${selector}.vditor-ir__node--expand`).join(', ');

/**
 * 行内 marker 的折叠规则（对齐 Obsidian 的 live preview）：
 * 光标或选区仍在某个行内格式节点内时，该节点的 marker 保持展开，用户可以直接
 * 编辑 `**`、`*`、`~~`、`` ` `` 等标记；选区离开该节点后才折叠。
 *
 * 只按「选区是否与节点相交」判断，不按输入停顿计时。这样：
 * - 输入 `**foo**` 后光标仍在粗体里 → `**` 一直可见，可直接改标记；
 * - 点进已有粗体 → 标记展开，点别处或移走光标 → 折叠；
 * - 选区跨多个行内节点时，Vditor 只重展开选区所在节点；本函数只做减法，不主动展开。
 *
 * 标题节点不在这里处理：`#` marker 位于行首，展开会让整行右移导致光标漂移
 * （ISS-76 / #211），仍由 setupHeadingExpandGuard 在下一帧立即折叠。
 */
function collapseMarkersOutsideSelection(editor: import('vditor').default | null): void {
  if (!editor) return;
  const ir = getIrElement(editor);
  if (!ir) return;
  const selection = window.getSelection();
  const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
  ir.querySelectorAll('.vditor-ir__node--expand').forEach((node) => {
    if (!(node instanceof Element)) return;
    // 标题 marker 由 #211 守卫立即折叠，不参与「光标在内保持展开」。
    if (/^H[1-6]$/.test(node.tagName)) return;
    const intersects = range ? rangeIntersectsNode(range, node) : false;
    if (!intersects) node.classList.remove('vditor-ir__node--expand');
  });
}

/** 选区是否与节点相交：光标在节点内、选区跨过节点都算；无选区时不算。 */
function rangeIntersectsNode(range: Range, node: Node): boolean {
  if (node.contains(range.startContainer) || node.contains(range.endContainer)) return true;
  // 选区整体跨过该节点（起点在节点前、终点在节点后）
  try {
    const nodeRange = document.createRange();
    nodeRange.selectNodeContents(node);
    const startsBeforeNode = range.compareBoundaryPoints(Range.START_TO_START, nodeRange) < 0;
    const endsAfterNode = range.compareBoundaryPoints(Range.END_TO_END, nodeRange) > 0;
    return startsBeforeNode && endsAfterNode;
  } catch {
    return false;
  }
}

/**
 * ISS-76：标题节点的 marker（`# `）位于文本之前；Vditor 在用户输入/方向键
 * 时给标题节点加 `vditor-ir__node--expand`，CSS 把 marker 从 0 宽渐变到
 * 可见宽（150ms transition），整段标题文本向右偏移，让光标的视觉位置
 * 向后「漂移」一格。220ms 后 IR_MARKER_COLLAPSE_DELAY_MS 才回退 --expand，
 * 光标视觉回到正确位置——表现为瞬时跳动（ISS-76 用户报告的现象）。
 *
 * 修法：标题节点上的 --expand 必须在下一帧之前就回退，不要让用户看到
 * marker 展开的中间态。粗体/斜体的 `**` 在文本两侧（`**foo**`），展开
 * 时不会让光标视觉位移，仍按原 220ms timer 走——保留「输入 `**foo**` 时
 * 短暂看到 `**`」的 UX。所以只对标题节点做立即折叠，其他 marker 类型
 * 不动。
 *
 * 为什么用 requestAnimationFrame 而不是 queueMicrotask：Vditor 设置 --expand
 * 的时点不一定先于本函数返回（取决于 Vditor 内部实现是先 expand 再 fire
 * input，还是反过来）。RAF 在所有同步工作完成后、下一次绘制前执行，能保证
 * 在用户看到这一帧时标题 marker 已经被折叠。
 *
 * 列表/引用等块级 marker（如果有）理论上也有同样问题，但用户报告只命中
 * 标题行；其他 marker 类型先用现状 220ms 折叠，不主动扩大修复面。
 *
 * 卸载竞态：RAF 在未来帧执行，可能在组件卸载、editor 被 destroy 之后才触发。
 * 闭包持有的旧 editor 引用会让 getIrElement 操作已分离的 DOM。传入 cancelled
 * getter（读 init effect 闭包的 cancelled 标志，cleanup 时翻转为 true），回调
 * 首行短路——与本文件 input()/keydown() 内其它 RAF 调用点（如 after() 里的
 * `if (cancelled) return;`）的既定卸载防护模式一致。
 */
function scheduleImmediateHeadingCollapse(
  editor: import('vditor').default | null,
  cancelled: () => boolean,
): void {
  if (!editor) return;
  const ir = getIrElement(editor);
  if (!ir) return;
  // 用 RAF 而非同步移除的原因：Vditor 在 input 事件里先批量移除所有节点的
  // --expand，再由 selection change 处理器给当前光标所在节点加回 --expand。
  // 两次 DOM 写都在同步路径里完成。RAF 在所有同步工作（包含 selection
  // change 处理器）完成后、下一次绘制前执行，能保证用户看到这一帧时
  // 标题 marker 已经被折叠——绕开 marker 从 0 宽渐变到可见宽的中间态。
  window.requestAnimationFrame(() => {
    // 卸载竞态防护：cleanup 已 destroy editor 并翻转 cancelled，直接返回，
    // 避免操作已分离的 DOM（与 init effect 内其它 RAF 调用点一致）。
    if (cancelled()) return;
    if (!editor) return;
    const liveIr = getIrElement(editor);
    if (!liveIr) return;
    liveIr.querySelectorAll(
      'h1.vditor-ir__node--expand, h2.vditor-ir__node--expand, h3.vditor-ir__node--expand, '
      + 'h4.vditor-ir__node--expand, h5.vditor-ir__node--expand, h6.vditor-ir__node--expand',
    ).forEach((node) => {
      node.classList.remove('vditor-ir__node--expand');
    });
  });
}

/**
 * 标题标记折叠守卫：Vditor 可给已有标题添加展开 class，也可由 Lute Spin
 * 整块替换为已带该 class 的新标题。分别监听 attributes 与 childList，
 * 在 mutation microtask 中清理标题展开状态，不依赖后续 input/RAF 回调。
 * 不据此宣称所有输入位置问题已修；隐藏 marker 的编辑边界另行处理。
 * 原行内 220ms 折叠回调与 RAF 兜底保持，代码/HTML/公式块不受此扩展影响。
 * disconnect 由组件卸载调用，避免继续处理已分离的 DOM。
 */
function setupHeadingExpandGuard(ir: HTMLElement, onExpandAdded?: () => void): () => void {
  const HEADING_EXPAND_SELECTOR =
    'h1.vditor-ir__node--expand, h2.vditor-ir__node--expand, h3.vditor-ir__node--expand, '
    + 'h4.vditor-ir__node--expand, h5.vditor-ir__node--expand, h6.vditor-ir__node--expand';
  const observer = new MutationObserver((mutations) => {
    for (const mutation of mutations) {
      // #211: Spin can replace a heading with a new, already-expanded node.
      // That is a childList mutation, not a later class attribute change.
      if (mutation.type === 'childList') {
        for (const node of mutation.addedNodes) {
          // Adopted nodes may come from another document/realm.
          if (node.nodeType !== Node.ELEMENT_NODE) continue;
          const added = node as Element;
          if (added.matches(HEADING_EXPAND_SELECTOR)) {
            added.classList.remove('vditor-ir__node--expand');
          }
          added.querySelectorAll(HEADING_EXPAND_SELECTOR).forEach((heading) => {
            heading.classList.remove('vditor-ir__node--expand');
          });
        }
        continue;
      }
      if (mutation.type !== 'attributes' || mutation.attributeName !== 'class') continue;
      const el = mutation.target;
      if (!(el instanceof Element)) continue;
      if (!el.classList.contains('vditor-ir__node--expand')) continue;
      const isHeading = /^H[1-6]$/.test(el.tagName);
      // Only inline decorations auto-collapse after a click. Block markers
      // expose editable code/HTML/math source and must remain expanded.
      if (onExpandAdded && el.matches(INLINE_MARKER_SELECTOR)) {
        onExpandAdded();
      }
      // 仅处理标题节点：tagName H1-H6 且当前带 --expand
      if (isHeading) {
        el.classList.remove('vditor-ir__node--expand');
      }
    }
  });
  observer.observe(ir, { subtree: true, childList: true, attributes: true, attributeFilter: ['class'] });
  // 挂载时同步清理一次已有 --expand（防御性，覆盖编辑器重建时残留的展开态）
  ir.querySelectorAll(HEADING_EXPAND_SELECTOR).forEach((node) => {
    node.classList.remove('vditor-ir__node--expand');
  });
  return () => observer.disconnect();
}

function editorHasFocus(editor: import('vditor').default): boolean {
  const ir = getIrElement(editor);
  return !!ir && (document.activeElement === ir || ir.contains(document.activeElement));
}

function nodeContainsLocalMedia(node: Node): boolean {
  if (!(node instanceof Element)) return false;
  return node.matches(LOCAL_MEDIA_NODE_SELECTOR) || node.querySelector(LOCAL_MEDIA_NODE_SELECTOR) !== null;
}

/**
 * 对 Vditor IR 模式编辑器 DOM 做 sanitize（ISS-168 编辑器部分）。
 *
 * 背景：ISS-168/169 已用 Vditor.preview 的 `transform` 钩子在渲染前
 * sanitize 修复了 PreviewPane 的内联 SVG 不显示 + XSS 问题。但 Vditor
 * 编辑器（mode: 'ir'）走完全不同的代码路径：setValue 内部调用
 * `vditor.ir.element.innerHTML = lute.Md2VditorIRDOM(markdown)`
 * （vditor/src/index.ts:330），不经过任何 transform 钩子。IR 模式没有
 * 暴露与 PreviewPane 等价的钩子——`IOptions.transform`（d.ts:601）虽有
 * 类型声明但 vditor 源码无任何使用点，仅 `IPreviewOptions.markdown.
 * transform`（previewRender.ts:95-96）真实生效。
 *
 * 备选方案：sanitize 整个 IR DOM 的 innerHTML，并额外清理 HTML block
 * 的隐藏 marker 文本。IR 模式会同时保存可见 preview DOM 和
 * `code[data-type="html-block"]` 中的转义源码；后者才是
 * Lute.VditorIRDOM2Md 反序列化为 MD 的来源之一。只清理 preview 会让
 * 保存时重新还原 `<script>` / `onerror`。`sanitizeVditorIrHtml` 会先清理
 * marker 文本，再用 DOMPurify 清理整体 IR DOM，同时：
 *   - 保留内联 `<svg>` 及子元素（`<rect>`/`<text>`/`<defs>`/...）、
 *     `viewBox`/`xmlns`/`fill`/`stroke` 等属性（让用户内联 SVG 配图
 *     在编辑器里也正常显示——ISS-168 的核心修复目标）；
 *   - 剥离 `<script>`、on* 事件处理器（`onerror`/`onload`/...）、
 *     `javascript:` 协议等危险内容；
 *   - 不会二次转义已经 Lute 转义过的 `<` → `&lt;`（保持用户代码块不
 *     被破坏：`a &lt; b` 仍输出 `a &lt; b`，不会变成 `a &amp;lt; b`）。
 *
 * 因此 sanitize 后的 IR DOM 仍能被 Lute.VditorIRDOM2Md 正确反序列化为
 * MD：`getValue()` 返回的 MD 仍含 svg 子元素（保存不丢 svg），不含
 * script 标签。
 *
 * 调用方负责在合适的时机（Vditor 渲染完成 / setValue 完成 / 用户输
 * 入稳定后）调用 `sanitizeIrDom`；不要在 input 事件回调内立即调用，
 * 否则会与 Vditor 自身的 setValue 死循环（用 applyingExternalValue /
 * sanitizingRef 双重 guard）。
 *
 * ISS-63 / DEC-118 sanitize 完成后重置 `.vditor-ir__preview[data-render="1"]`
 * 的 data-render 为 "0" 并重跑 Vditor 内置代码块渲染器：DOMPurify 整体重写
 * IR DOM 后 Vditor 内部 mermaid / echarts 等异步渲染拿到的是 detached 节
 * 点引用，svg / canvas 写入被丢弃。重置 data-render 让 Vditor 知道这些 preview
 * 需要重新处理；调 `Vditor.mermaidRender` / `Vditor.mathRender` 等静态方法
 * 让渲染器找到新 IR DOM 节点引用，异步产物会写到活节点上。
 */
/**
 * ISS-69：在 IR DOM 整体重写（`ir.innerHTML = ...`）前后保留 Selection。
 *
 * `ir.innerHTML = ...` 会丢弃当前 Selection 关联的所有 Range（HTML 规范：
 * innerHTML 写入丢弃 selection）。编辑器内删除/输入路径如果一定要整体
 * 重写 IR DOM，靠「直接保留 Range 对象 + addRange」会指向 detached
 * 节点，恢复必失败。采用「文本偏移」快照：把 anchor/focus 表达为从 IR
 * 根节点起算的累积 text 偏移，重写后用 TreeWalker 在新 text node 上
 * 重新定位。clamp 到文末，失败时静默降级（不影响 sanitize 安全处理）。
 *
 * 不在 IR 子树内的 Selection（用户点了别处再切回）返回 null，跳过恢复
 * 避免误改其他面板的选区。
 */
type IrSelectionSnapshot = { anchor: number; focus: number; backward: boolean } | null;

function captureSelectionOffsets(ir: HTMLElement): IrSelectionSnapshot {
  try {
    const selection = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!selection || selection.rangeCount === 0) return null;
    const range = selection.getRangeAt(0);
    if (!ir.contains(range.startContainer) || !ir.contains(range.endContainer)) return null;

    const measureTo = (node: Node, offset: number): number => {
      const probe = document.createRange();
      probe.selectNodeContents(ir);
      probe.setEnd(node, offset);
      return probe.toString().length;
    };

    const anchor = measureTo(range.startContainer, range.startOffset);
    const focus = measureTo(range.endContainer, range.endOffset);
    return {
      anchor,
      focus,
      backward: selection.anchorNode
        ? (selection.anchorNode === range.endContainer
          && selection.anchorOffset === range.endOffset)
        : false,
    };
  } catch {
    return null;
  }
}

function restoreSelectionOffsets(ir: HTMLElement, snap: IrSelectionSnapshot): void {
  if (!snap) return;
  try {
    const selection = window.getSelection();
    if (!selection) return;

    const walker = document.createTreeWalker(ir, NodeFilter.SHOW_TEXT, null);
    let anchorNode: Text | null = null;
    let anchorLocal = 0;
    let focusNode: Text | null = null;
    let focusLocal = 0;
    let consumed = 0;

    let current = walker.nextNode() as Text | null;
    while (current) {
      const length = current.data.length;
      if (!anchorNode && consumed + length >= snap.anchor) {
        anchorNode = current;
        anchorLocal = Math.max(0, snap.anchor - consumed);
      }
      if (!focusNode && consumed + length >= snap.focus) {
        focusNode = current;
        focusLocal = Math.max(0, snap.focus - consumed);
      }
      consumed += length;
      if (anchorNode && focusNode) break;
      current = walker.nextNode() as Text | null;
    }

    // 找不到对应 text node（极端 sanitize 剥掉所有文本）时静默跳过
    if (!anchorNode || !focusNode) return;

    const range = document.createRange();
    range.setStart(anchorNode, anchorLocal);
    range.setEnd(focusNode, focusLocal);
    selection.removeAllRanges();
    selection.addRange(range);

    // anchor/focus 在 range 上的位置决定方向；backward 选区方向仅在
    // anchor === range.end / focus === range.start 时需要重新设 base/extent，
    // 否则 addRange 已按正向设好。这里不再额外调整以保持简洁，jsdom
    // 不暴露 setBaseAndExtent，真实浏览器也由默认行为处理。
  } catch {
    // 静默降级，不影响 sanitize 安全处理
  }
}

/**
 * ISS-69：`sanitizeIrDom` 同时返回 `sourceChanged`（HTML-block marker
 * 源码变化，决定是否要 emitEditorValueIfChanged 触发父组件 onChange）
 * 与 `securityChanged`（是否真的剥除了危险内容，决定 input 回调取
 * nextValue 时该用 `editor.getValue()` 还是 callback 参数 `value`）。
 * 两个语义独立，调用方按需读取。
 */
type SanitizeIrDomResult = {
  sourceChanged: boolean;
  securityChanged: boolean;
};

function sanitizeIrDom(editor: import('vditor').default | null, markdownSource: string): SanitizeIrDomResult {
  if (!editor) return { sourceChanged: false, securityChanged: false };
  const ir = getIrElement(editor);
  if (!ir) return { sourceChanged: false, securityChanged: false };
  const original = ir.innerHTML;
  if (original === '') return { sourceChanged: false, securityChanged: false };
  const result = sanitizeVditorIrHtml(original);
  // ISS-69：用 securityChanged 门控整体 innerHTML 重写。`changed` 在
  // DOMPurify / 浏览器 HTML parser 仅做序列化规范化（属性顺序、SVG
  // 属性大小写、自闭合标签、空白等）时也会为 true —— 那种情况下整体
  // 重写 IR DOM 没有安全收益，但会摧毁 Selection 引发「删除未生效」体感。
  // `securityChanged` 仅在真正剥除了危险节点/属性/URI 时为 true，整体
  // 重写前/后用文本偏移快照保留 Selection（见 captureSelectionOffsets）。
  if (result.securityChanged) {
    const snap = captureSelectionOffsets(ir);
    ir.innerHTML = result.html;
    restoreSelectionOffsets(ir, snap);
  }
  repairSvgIrPreviewsFromMarkdown(ir, markdownSource);
  // ISS-205：多行 HTML 包裹块（<div align> 等）被 Lute 按空行拆散后的
  // 视觉重组——隐藏孤立开/闭标签横条 + 中间段落注入对齐 class。与 SVG
  // 修复同一挂接时机（sanitize 后、异步代码块重渲染前），round-trip 安全。
  repairSplitWrapperHtmlIrPreviews(ir);
  // ISS-63 / DEC-118：sanitize 完成后重跑 Vditor 内部代码块渲染器，让
  // mermaid / echarts 等异步产物写入 sanitize 后的新 IR DOM 活节点（绕
  // 开 detached-node 竞争）。Try/catch 防 unhandled rejection + 卸载竞态
  // 检查防 await 期间 editor 被 cleanup 销毁。
  rerenderAsyncCodeBlocks(editor);
  return { sourceChanged: result.sourceChanged, securityChanged: result.securityChanged };
}

/**
 * 重跑 Vditor 内部代码块渲染器，让 mermaid / echarts / mathjax / flowchart /
 * plantuml / graphviz / markmap / mindmap / abc / smiles / chart 等异步
 * 渲染产物能正确写入 sanitize 后的新 IR DOM 节点（绕过 folia sanitize
 * 与 Vditor 异步渲染之间的 detached-node 竞争 —— ISS-63 / DEC-118）。
 *
 * cdn / theme 从 editor 实例动态拿（避免 hardcoded 主题与编辑器切换不一
 * 致）。try/catch 包裹所有 Render 调用 + 卸载竞态检查防止 mermaid /
 * katex 加载失败变成 unhandled rejection。
 *
 * 用 `editor.constructor` 拿 Vditor 类引用（避免 `await import('vditor')`
 * 的二次动态 import —— 在 vitest jsdom 环境中 fire-and-forget promise
 * 链会让 AppLayout 异步启动链 flake，3 次跑有 1 次等不到 read_opened_document
 * invoke 调用）。Vditor 已在 useEffect 内 await import 完成，editor 实例
 * 持有同一类引用，`editor.constructor.mermaidRender` 与 `Vditor.mermaidRender`
 * 等价。
 *
 * addScript 二次调用因 script 标签已存在会直接 resolve；mermaid.render
 * / echarts.init 等渲染部分会重新跑，把 svg / canvas 写入新 IR DOM 节
 * 点。Vditor 内部 input handler 不会自动响应 data-render 重置，这里不
 * 重置 data-render（Vditor.processCodeRender 末尾总是设为 "1"，但我
 * 们直接调 Render 方法绕过 processCodeRender，data-render 维持 sanitize
 * 后的值，不影响功能）。
 *
 * 只在 .vditor-ir__preview 内运行渲染器。IR 同时保留可编辑源码和
 * 预览副本，二者都带 language-* 类。传入整个 IR 会把源码也变成
 * SVG、画布或错误提示，下一次编辑就会反向污染 Markdown。
 */
type RendererSpec = {
  selector: string;
  needsMath: boolean;
  call: (Vditor: typeof import('vditor').default, ir: HTMLElement, cdn: string, theme: string) => void;
  callMath: (Vditor: typeof import('vditor').default, ir: HTMLElement, cdn: string, math: Record<string, unknown>) => void;
};

const ASYNC_RENDERER_SPECS: ReadonlyArray<RendererSpec> = [
  {
    selector: '.language-mermaid',
    needsMath: false,
    call: (V, ir, cdn, theme) => V.mermaidRender(ir, cdn, theme),
    callMath: () => {},
  },
  {
    selector: '.language-flowchart',
    needsMath: false,
    call: (V, ir, cdn) => V.flowchartRender(ir, cdn),
    callMath: () => {},
  },
  {
    selector: '.language-plantuml',
    needsMath: false,
    call: (V, ir, cdn) => V.plantumlRender(ir, cdn),
    callMath: () => {},
  },
  {
    selector: '.language-graphviz',
    needsMath: false,
    call: (V, ir, cdn) => V.graphvizRender(ir, cdn),
    callMath: () => {},
  },
  {
    selector: '.language-markmap',
    needsMath: false,
    call: (V, ir, cdn) => V.markmapRender(ir, cdn),
    callMath: () => {},
  },
  {
    selector: '.language-mindmap',
    needsMath: false,
    call: (V, ir, cdn, theme) => V.mindmapRender(ir, cdn, theme),
    callMath: () => {},
  },
  {
    selector: '.language-echarts',
    needsMath: false,
    call: (V, ir, cdn, theme) => V.chartRender(ir, cdn, theme),
    callMath: () => {},
  },
  {
    selector: '.language-abc',
    needsMath: false,
    call: (V, ir, cdn) => V.abcRender(ir, cdn),
    callMath: () => {},
  },
  {
    selector: '.language-smiles',
    needsMath: false,
    call: (V, ir, cdn, theme) => V.SMILESRender(ir, cdn, theme),
    callMath: () => {},
  },
  {
    selector: '.language-math',
    needsMath: true,
    call: () => {},
    callMath: (V, ir, cdn, math) => V.mathRender(ir, { cdn, math }),
  },
];

/**
 * 对一段 source text 算一个稳定的短 hash（djb2 xor variant），用于
 * 比对"块源代码是否变化"。不需要加密强度，只需要稳定 + 冲突率极低
 * （djb2 在 32-bit 空间碰撞概率 < 1e-9 for strings < 1000 chars）。
 */
function hashBlockSource(text: string): string {
  let h = 5381;
  for (let i = 0; i < text.length; i++) {
    h = ((h << 5) + h) ^ text.charCodeAt(i);
  }
  return (h >>> 0).toString(36);
}

function rerenderAsyncCodeBlocks(editor: import('vditor').default): void {
  try {
    if (!editor) return;
    const ir = getIrElement(editor);
    if (!ir) return;
    // editor.constructor === Vditor 类（Vditor 在 useEffect 内已加载，
    // editor 实例持有同一类引用，静态方法直接可用）。这种用法避免
    // `await import('vditor')` 二次动态导入导致 vitest jsdom + React act
    // microtask 链 flake。
    const Vditor = editor.constructor as typeof import('vditor').default;
    const opts = (editor as unknown as {
      vditor?: { options?: { cdn?: string; theme?: string; preview?: { math?: Record<string, unknown> } } };
    }).vditor?.options ?? {};
    const cdn = opts.cdn ?? '/vditor';
    const theme = opts.theme === 'dark' ? 'dark' : 'light';
    const mathOptions = opts.preview?.math ?? { inlineDigit: false, macros: {} };

    // 先找预览容器，普通正文仅做一次 DOM 查找。已渲染或正在渲染的块无需重跑。
    for (const preview of ir.querySelectorAll<HTMLElement>('.vditor-ir__preview')) {
      for (const spec of ASYNC_RENDERER_SPECS) {
        const el = preview.querySelector<HTMLElement>(spec.selector);
        if (!el || el.dataset.processed === 'true') continue;
        const hash = hashBlockSource(el.textContent ?? '');
        if (el.getAttribute('data-source-hash') === hash) continue;
        el.setAttribute('data-source-hash', hash);
        if (spec.needsMath) spec.callMath(Vditor, preview, cdn, mathOptions);
        else spec.call(Vditor, preview, cdn, theme);
      }
    }
  } catch (error) {
    // mermaid / echarts / katex 等加载失败或渲染抛错时不能让 promise
    // 变成 unhandled rejection；记录 console.error 便于用户定位。
    console.error('[Folia] rerenderAsyncCodeBlocks 失败:', error);
  }
}

export function WysiwygEditorPane({ source, onChange, onUserInput, flushInputRef, onViewComplexTable, filePath, documentId, onHistoryApiChange, onOpenRelativeDocument }: WysiwygEditorPaneProps) {
  const settings = useSettings();
  const t = useCallback(
    (key: Parameters<typeof translate>[1]) => translate(settings.locale, key),
    [settings.locale],
  );
  const imageAssetStore = useImageAssetStore();
  const hostRef = useRef<HTMLDivElement>(null);
  const localMediaWarning = useLocalMediaWarning(hostRef, documentId ?? filePath);
  // ISS-190：代码块复制按钮 overlay 层（与 host 同级，在 pane 内）。
  // 按钮由 codeBlockCopyService append 到此 div，**绝不进入 Vditor IR DOM**，
  // 避免 editor.getValue() 经 Lute 反序列化把按钮写回 markdown 污染文档。
  const codeCopyOverlayRef = useRef<HTMLDivElement>(null);
  const editorRef = useRef<import('vditor').default | null>(null);
  // ISS-228：onHistoryApiChange 走 ref 转发而不是进 init effect deps——
  // 进 deps 会让回调身份变化触发 Vditor 销毁重建（init effect 本体）。
  const onHistoryApiChangeRef = useRef(onHistoryApiChange);
  useEffect(() => {
    onHistoryApiChangeRef.current = onHistoryApiChange;
  }, [onHistoryApiChange]);
  const applyingExternalValue = useRef(false);
  const externalValueEpoch = useRef(0);
  const latestSource = useRef(source);
  const onOpenRelativeDocumentRef = useRef(onOpenRelativeDocument);
  useEffect(() => { onOpenRelativeDocumentRef.current = onOpenRelativeDocument; }, [onOpenRelativeDocument]);
  const collapseTimerRef = useRef<number | null>(null);
  // ISS-106：setupHeadingExpandGuard 返回的 disconnect 函数；init effect
  // cleanup 调用。用 ref 而非局部变量：Vditor 在 .then 异步初始化，组件可能
  // 在初始化完成前卸载，cleanup 跑时 ref 仍为初始 null，判空调用即可。
  const disconnectHeadingGuardRef = useRef<(() => void) | null>(null);
  const lastComplexBlocksRef = useRef<HtmlTableBlock[]>([]);
  // ISS-168 编辑器部分：sanitize 写入 innerHTML 会触发 Vditor 自身的
  // 渲染回调，需要此 guard 防止 setValue -> sanitize -> input 死循环。
  const sanitizingRef = useRef(false);
  const initializingRef = useRef(false);
  const userInteractedRef = useRef(false);
  const pendingInput = useRef(false);
  // ISS-94：新建空白文件时编辑器初始化完成后自动 focus 一次。
  // ref 标记「已 focus 过一次」，避免 after() 重入或组件重渲染时反复抢焦点。
  // Vditor 按 filePath 变化销毁重建（init effect cleanup），cleanup 中重置为 false。
  const focusedOnceRef = useRef(false);
  const [phase, setPhase] = useState<EditorPhase>('loading');
  const [imageDiagnostics, setImageDiagnostics] = useState<RenderDiagnostic[]>([]);
  // retryKey 递增时强制重新初始化 Vditor
  const [retryKey, setRetryKey] = useState(0);
  // 如果 [source] effect 在 editor 就绪前触发，缓存待应用的内容
  const pendingSourceRef = useRef<string | null>(null);

  useEffect(() => {
    latestSource.current = source;
  }, [source]);

  const emitEditorValueIfChanged = useCallback((editor: import('vditor').default) => {
    const sanitizedValue = editor.getValue();
    if (sanitizedValue !== latestSource.current) {
      onChange(sanitizedValue);
    }
  }, [onChange]);

  /**
   * DEC-119 / ISS-179 Phase 3：拦截 paste/drop 拖入的 image File，
   * 注册到共享 ImageAssetStore 并把待落盘 markdown 片段插入 Vditor。
   * 流程：pickImageFiles -> 若非空 -> preventDefault 阻止 Vditor 默认
   * （Base64）行为 -> registerImageAssetFromFile -> editor.insertValue。
   * 非 image 内容（如纯文本）放行 Vditor 默认处理。
   *
   * 复用 editorRef + imageAssetStore 闭包，避免触发 Vditor 重建。
   * 注册 / 插入均 async，串行处理多张图，最后统一在 onChange 触发。
   */
  const handleImageFiles = useCallback(
    async (event: ClipboardEvent | DragEvent): Promise<boolean> => {
      const dt = 'clipboardData' in event ? event.clipboardData : event.dataTransfer;
      if (!dt) return false;
      const items = dt.items;
      if (!items) return false;
      const files = pickImageFiles(items as unknown as DataTransferItemList);
      if (files.length === 0) return false;
      event.preventDefault();
      event.stopPropagation();
      const editor = editorRef.current;
      if (!editor) return true;
      try {
        const fragments: string[] = [];
        for (const file of files) {
          // ISS-211：传入当前文档路径,persisted 资产按本文档重算相对路径,
          // 避免跨文档重插时写出错误目录。
          const result = await registerImageAssetFromFile(imageAssetStore, file, undefined, { docPath: filePath });
          fragments.push(result.markdown);
        }
        if (fragments.length > 0) {
          // 用换行分隔多张图，避免贴成一团
          editor.insertValue(fragments.join('\n\n'));
          // 触发 onChange 让上层 source prop 同步
          emitEditorValueIfChanged(editor);
        }
      } catch (error) {
        // registerImageAssetFromFile 失败不应让编辑器锁死；记录错误让用户感知
        console.error('[Folia] 粘贴/拖入图片注册失败:', error);
      }
      return true;
    },
    [imageAssetStore, emitEditorValueIfChanged, filePath],
  );

  /**
   * ISS-67：文本类粘贴处理。
   *
   * 默认（Cmd/Ctrl+V）强制按 text/plain 插入：用 insertValue(text, false)
   * 的 render=false 走「不解析 markdown」的纯文本路径，避免剪贴板里的
   * <h2> 等块级格式被 Lute 转成独立块、把当前段落「撑开」造成跳行。
   *
   * Cmd/Ctrl+Shift+V（isRichPasteShortcut 命中）放行，让 Vditor 按源格式
   * （text/html）粘贴，保留富文本能力。返回 false 表示「未处理、放行默认」。
   */
  const handleTextPaste = useCallback(
    (event: ClipboardEvent): boolean => {
      // 富文本快捷键：放行 Vditor 默认（HTML→markdown）粘贴
      if (isRichPasteShortcut(event)) return false;
      const text = extractPlainText(event);
      // 没有 text/plain（如只有图片，或只有 text/html）→ 放行，交由后续逻辑 / Vditor
      if (text === null) return false;
      const editor = editorRef.current;
      if (!editor) return false;
      event.preventDefault();
      // render=false：作为纯文本插入，不把内容当 markdown 重新渲染
      editor.insertValue(text, false);
      emitEditorValueIfChanged(editor);
      return true;
    },
    [emitEditorValueIfChanged],
  );

  const lockComplexTables = useCallback(() => {
    const editor = editorRef.current;
    if (!editor) return;
    const host = hostRef.current;
    if (!host) return;

    const irRoot = host.querySelector<HTMLElement>('.vditor-ir') ?? host;
    const tables = irRoot.querySelectorAll<HTMLTableElement>('table');
    if (tables.length === 0) return;

    const currentValue = editor.getValue();
    const complex = classifyHtmlTableBlocks(currentValue).complex;
    lastComplexBlocksRef.current = complex;
    let complexCursor = 0;

    tables.forEach((table) => {
      const hasMerge = table.querySelector('[rowspan], [colspan]');
      if (!hasMerge) {
        return;
      }
      const block = complex[complexCursor++];
      table.setAttribute(FOLIA_LOCKED_ATTR, FOLIA_LOCKED_VALUE);
      table.setAttribute('contenteditable', 'false');
      if (block) {
        table.setAttribute('data-folia-locked-index', String(block.index));
      }
      table.classList.add('folia-locked-table');
    });
  }, []);

  useEffect(() => {
    return () => {
      if (collapseTimerRef.current !== null) {
        window.clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
    };
  }, []);

  // DEC-122 Phase 3 收口：监听主 IR 内 <img> 的 load / error 事件，
  // 聚合失败的资源为 RenderDiagnostic[]，渲染在编辑器上方的 banner
  // （不在 IR DOM 内，避免 caret / focus 风险）。onload 也收集以便
  // 用户后续可点击「详情」查看 imageDiagnostics。
  //
  // ISS-217 扩展：① 挂起看门狗——代理黑洞等场景下 img 请求挂起 60s+
  // 期间没有任何 error 事件，banner 原本不会触发；watchRemoteImages 对
  // 「已发起请求且迟迟未完成」的远程图片按 30s 超时上报（走与 error 完全
  // 相同的 reportDiagnostic 记账路径，后续真实 error 到达时按 src 替换
  // 升级消息、load 到达时清除）。② deps 从 [] 收紧为 [filePath, retryKey]，
  // 文档切换 / 编辑器重建时重置聚合，防止指向已销毁 img 的陈旧条目残留
  // （重试按钮变死按钮）。
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;

    const aggregate: RenderDiagnostic[] = [];
    const seen = new Set<string>();
    // ISS-208 真机复测修正:error 与 load 之间 img 的 src 会变(error 时是
    // 原始路径,resolver 写回 data URL 后 load 携带 data: src),按 src 关联
    // 必然 miss。元素级 WeakMap 为主查找(两事件之间元素身份稳定),src Map
    // 仅作重建节点跨元素兜底。
    const diagByElement = new WeakMap<HTMLImageElement, RenderDiagnostic>();
    const diagBySrc = new Map<string, RenderDiagnostic>();
    setImageDiagnostics([]);

    // ISS-217：error 与 timeout 两条来源共用的插入/替换记账——元素身份
    // 优先于 src 匹配（重试会把同一元素的 src 改成 ?folioRetry=N 唯一
    // URL，后续 error 携带新 src，按元素才能升级原条目而不是追加第二条）。
    const reportDiagnostic = (img: HTMLImageElement, diag: RenderDiagnostic): void => {
      const src = diag.src ?? rawImgSrc(img);
      if (!src) return;
      const existing = diagByElement.get(img) ?? (seen.has(src) ? diagBySrc.get(src) : undefined);
      if (existing) {
        // 重建节点/重复上报:不重复入列,但必须把「最新 diag 对象引用」
        // 写回两条索引——否则后续 load 查不到关联,banner 残留(_review M2)。
        const at = aggregate.indexOf(existing);
        if (at >= 0) aggregate[at] = diag;
        // 旧 src 键（可能与重试后的新 src 不同）随旧条目一并退役。
        if (existing.src && existing.src !== src) {
          diagBySrc.delete(existing.src);
          seen.delete(existing.src);
        }
        diagByElement.set(img, diag);
        diagBySrc.set(src, diag);
        seen.add(src);
        // ISS-217：原实现 seen 分支替换后不 flush，升级消息要等下一次
        // 事件才渲染；timeout→error 的升级正依赖此路径，补上立即 flush。
        setImageDiagnostics([...aggregate]);
        return;
      }
      seen.add(src);
      aggregate.push(diag);
      diagByElement.set(img, diag);
      diagBySrc.set(src, diag);
      setImageDiagnostics([...aggregate]);
    };

    // ISS-217：诊断携带原始 src attribute 而非解析后的 img.src 属性——
    // 后者会把相对路径解析成绝对 URL（http://localhost/...），导致「仅远程
    // 图片可重试」的判定失效，且与 retryRemoteImageByUrl 的 attribute 精确
    // 匹配天然一致。
    const rawImgSrc = (img: HTMLImageElement): string =>
      img.getAttribute('src') ?? '';

    const classifyError = (img: HTMLImageElement, error: boolean): RenderDiagnostic | null => {
      const src = rawImgSrc(img);
      if (!src) return null;
      // CSP 不再拦截 http: 图片（ISS-110 放开 img-src/media-src 的 http:），
      // http 图片失败只可能是 DNS/网络/404/解码，按 not-found/decode-failed 归类，
      // 不再误报「图片协议被阻止」。
      const code: RenderDiagnostic['code'] = error
        ? (src.startsWith('asset:') || src.startsWith('data:') ? 'decode-failed' : 'not-found')
        : 'decode-failed';
      return {
        code,
        message: error
          ? (code === 'not-found' ? '找不到图片' : '图片数据损坏')
          : '图片加载失败',
        language: img.alt ?? undefined,
        src,
      };
    };

    const handleImgError = (event: Event): void => {
      const target = event.target as Element | null;
      if (!(target instanceof HTMLImageElement)) return;
      const src = rawImgSrc(target);
      if (!src) return;
      // 同 src 重复 error 更新条目（不重复入列），保证 aggregate 单条且
      // 后续 load 可按 src 移除（重建节点/重复失败均覆盖）。
      const diag = classifyError(target, true);
      if (!diag) return;
      reportDiagnostic(target, diag);
    };

    // ISS-208：与 error 对称的 load 监听——同一 src 后来加载成功
    // （data URL 写回 / 文件恢复 / 重试补载）时移除它的陈旧错误，
    // banner 实时收敛；按 src 关联，不影响其他 img 的错误。
    const handleImgLoad = (event: Event): void => {
      const target = event.target as Element | null;
      if (!(target instanceof HTMLImageElement)) return;
      const src = rawImgSrc(target);
      if (!src) return;
      // 主查找:元素级(error 与 load 之间元素身份稳定,src 可能已从原始
      // 路径变为 data URL);兜底:src 级(重建节点的 src 命中旧错误)。
      const diag = diagByElement.get(target) ?? diagBySrc.get(src);
      if (!diag) return;
      diagByElement.delete(target);
      // 清理条目自身的 src 键（重试后可能与 load 携带的 src 不同）+ 本次
      // load 的 src 键兜底。
      if (diag.src) {
        diagBySrc.delete(diag.src);
        seen.delete(diag.src);
      }
      diagBySrc.delete(src);
      seen.delete(src);
      const index = aggregate.indexOf(diag);
      if (index >= 0) {
        aggregate.splice(index, 1);
        setImageDiagnostics([...aggregate]);
      }
    };

    // ISS-217：挂起看门狗。只对「进入过视口」（IntersectionObserver——
    // lazy 视口外的图片不参与计时）且 !complete 的远程图片计时，30s 无
    // 进展上报 timeout（文案软化：慢网大图也可能超时，load 到达时自动
    // 清除；currentSrc 不能作开始信号——挂起中的请求其为空串，见服务
    // 头注实证）。
    const stopWatchdog = watchRemoteImages(host, {
      onTimeout: (img) => {
        const src = rawImgSrc(img);
        if (!src) return;
        reportDiagnostic(img, {
          code: 'timeout',
          message: '图片加载超时（网络较慢或图片源被阻断）',
          language: img.alt ?? undefined,
          src,
        });
      },
    });

    host.addEventListener('error', handleImgError, true);
    host.addEventListener('load', handleImgLoad, true);
    return () => {
      stopWatchdog();
      host.removeEventListener('error', handleImgError, true);
      host.removeEventListener('load', handleImgLoad, true);
    };
  }, [filePath, retryKey]);

  // ISS-187：Vditor 在初始化 / 外部 setValue 之外仍可能重建 IR 子树。
  // localImageResolver 写入的 asset URL 属于展示态 DOM；旧 <img> 被替换
  // 后，新节点会恢复成 ../../figures/... 并再次加载失败。DOMPurify 后置
  // 清理还可能保留 <img> 却剥掉未知 asset: 协议的 src。这里只观察
  // childList / 媒体属性，在新增子树包含媒体节点时于下一帧补做幂等解析。
  //
  // 不要在 initializing / sanitizing 阶段丢弃 MutationRecord：真实 Vditor
  // 初始化会在这些阶段末尾再次替换 IR 子树，而显式解析可能早于这次替换。
  // 下一帧统一扫描当前存活 DOM，既能避开中间态，也能合并同一批变更。
  useEffect(() => {
    const host = hostRef.current;
    if (!host || !filePath || typeof MutationObserver === 'undefined') return undefined;

    let resolveFrame: number | null = null;
    const observer = new MutationObserver((records) => {
      const mediaChanged = records.some((record) => {
        if (record.type === 'attributes') {
          return record.target instanceof Element && record.target.matches(LOCAL_MEDIA_NODE_SELECTOR);
        }
        return Array.from(record.addedNodes).some(nodeContainsLocalMedia);
      });
      if (!mediaChanged || resolveFrame !== null) return;
      resolveFrame = window.requestAnimationFrame(() => {
        resolveFrame = null;
        if (!host.isConnected) return;
        void resolveLocalImages(host, filePath);
        applyLazyLoadingToRemoteImages(host);
      });
    });
    observer.observe(host, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['src', 'srcset', 'poster', 'style'],
    });
    return () => {
      observer.disconnect();
      if (resolveFrame !== null) window.cancelAnimationFrame(resolveFrame);
    };
  }, [filePath]);

  // 清理阶段拿不到 Vditor 初始化回调里的 options，用同一个发布入口补提输入。
  const inputPublisherRef = useRef<((value: string) => void) | null>(null);
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let cancelled = false;
    setPhase('loading');

    const markUserInteracted = () => {
      userInteractedRef.current = true;
    };
    // Vditor 会延迟派发 options.input。只在编辑面发生真实内容变化后补提，
    // 单纯点击、方向键或渲染回填不能让 Lute 规范化结果变成未保存的修改。
    const markInput = () => {
      if (initializingRef.current || applyingExternalValue.current || sanitizingRef.current) return;
      if (userInteractedRef.current) pendingInput.current = true;
    };
    host.addEventListener('input', markInput, true);
    host.addEventListener('beforeinput', markUserInteracted, true);
    host.addEventListener('paste', markUserInteracted, true);
    host.addEventListener('drop', markUserInteracted, true);

    // DEC-119 / ISS-179 Phase 3：拦截 paste/drop 中的 image File，
    // 走 ImageAssetStore -> 待落盘 markdown 插入 Vditor。
    // 非 image 内容返回 false，让 markUserInteracted / Vditor 默认处理。
    //
    // ISS-67：对 paste 事件，图片处理先行；若未命中图片，再交给
    // handleTextPaste 做纯文本粘贴（默认 Cmd/Ctrl+V）或放行富文本
    // （Cmd/Ctrl+Shift+V）。drop 事件不涉及纯文本降级，保持原行为。
    const pasteHandler = (event: Event) => {
      const ce = event as ClipboardEvent;
      void handleImageFiles(ce).then((handled) => {
        if (!handled) handleTextPaste(ce);
      });
    };
    const dropHandler = (event: Event) => {
      void handleImageFiles(event as DragEvent);
    };
    // ISS-107：拦截复制，剔除 Vditor IR 的 markdown marker（`**`/`#`/`[]()` 等），
    // 避免 text/plain 残留字面量标记；text/html 保留 strong/em/a 语义。仅处理
    // 编辑器内选区，编辑器外复制放行默认。cut 不在本次范围（preventDefault 会
    // 阻止默认删除，需另接删除路径，风险与收益另议）。
    const copyHandler = (event: ClipboardEvent) => {
      const editor = editorRef.current;
      if (!editor) return;
      const ir = getIrElement(editor);
      if (!ir || !event.clipboardData) return;
      const selection = typeof window !== 'undefined' ? window.getSelection() : null;
      if (!selection || selection.rangeCount === 0 || selection.isCollapsed) return;
      const range = selection.getRangeAt(0);
      // 选区不在 IR 子树内（如用户选了别的面板）→ 放行默认 copy
      if (!ir.contains(range.commonAncestorContainer)) return;
      const serialized = serializeSelectionForClipboard(range);
      if (!serialized) return;
      event.preventDefault();
      event.clipboardData.setData('text/plain', serialized.plain);
      event.clipboardData.setData('text/html', serialized.html);
    };
    host.addEventListener('paste', pasteHandler);
    host.addEventListener('drop', dropHandler);
    host.addEventListener('copy', copyHandler);

    // #113：双击选词失效修复。Vditor IR 的 click handler 在每次 click 时通过
    // expandMarker → setSelectionFocus(range) 把 selection 重置为 click 时刻
    // 的 collapsed 光标，浏览器原生「dblclick 选词」被覆盖。后果：用户视觉上
    // 看到词被选中，JS 选区却为空；按 Backspace 时 Vditor 把 BS 当作光标前向
    // 删除（且因 cursor 落在 </p> 末尾，第一次 BS 完全没有可见效果），造成
    // 「选词后第一次删除无反应，第二次才生效」的体感。
    //
    // 在 host 上挂一个 capture-phase dblclick 监听：用 caretRangeFromPoint
    // 反推 click 时刻所在的 text node + 字符偏移，在该 text node 上人工算
    // 词边界（中文按 \S / \s 切）并把 selection 设到「词首到词尾」。这样
    // 后续 Backspace 走的就是有 selection 的删除路径。注意：
    // 1) target 可能是 <pre> / <p> 等 element（target.firstChild 不是 text
    //    node），不能依赖 target.nodeType === 3；改用 caretRangeFromPoint 的
    //    startContainer 作为 text node。
    // 2) 不调 preventDefault——浏览器默认 dblclick 选词是有效的，prevent
    //    反而会让 BS 走不到「删除选区」分支。
    const dblClickWordSelect = (event: MouseEvent) => {
      const irEl = editorRef.current?.vditor.ir?.element;
      if (!irEl) return;
      const target = event.target as Node | null;
      if (!target || !irEl.contains(target)) return;

      const doc = (irEl.ownerDocument ?? document);
      const caretRange = (doc as Document & { caretRangeFromPoint?: (x: number, y: number) => Range | null })
        .caretRangeFromPoint?.(event.clientX, event.clientY);
      if (!caretRange) return;
      const textNode = caretRange.startContainer;
      if (!textNode || textNode.nodeType !== 3) return;
      // 仅当 caret 落在 IR 子树内的 text node
      if (!irEl.contains(textNode)) return;

      const text = (textNode as Text).data ?? '';
      const offset = caretRange.startOffset;
      // 词边界：非空白 / 空白切换点
      const isWordChar = (ch: string) => /\S/.test(ch);
      let start = offset;
      while (start > 0 && isWordChar(text[start - 1])) start--;
      let end = offset;
      while (end < text.length && isWordChar(text[end])) end++;
      // 仅当确实有可见词（避免在空白处误建空 selection）
      if (start === end) return;

      const newRange = doc.createRange();
      newRange.setStart(textNode, start);
      newRange.setEnd(textNode, end);
      const sel = (doc.defaultView ?? window).getSelection();
      if (!sel) return;
      sel.removeAllRanges();
      sel.addRange(newRange);
    };
    host.addEventListener('dblclick', dblClickWordSelect, true);

    void Promise.all([
      import('vditor/dist/index.css'),
      import('vditor'),
    ]).then(([, { default: Vditor }]) => {
      if (cancelled || !hostRef.current) return;

      initializingRef.current = true;
      userInteractedRef.current = false;
      const options: NonNullable<ConstructorParameters<typeof Vditor>[1]> = {
        value: latestSource.current,
        mode: 'ir',
        height: '100%',
        width: '100%',
        cdn: '/vditor',
        lang: 'zh_CN',
        i18n: VDITOR_PREVIEW_I18N,
        toolbar: [],
        resize: { enable: false },
        counter: { enable: false },
        cache: { enable: false },
        link: {
          click(element: Element) {
            const url = element.getAttribute('href') ?? element.textContent ?? '';
            if (!url) return;
            const kind = classifyDocumentLink(url);
            if (kind === 'anchor') {
              let id = url.slice(1);
              try { id = decodeURIComponent(id); } catch { /* 保留原始 id */ }
              [...(hostRef.current?.querySelectorAll('[id]') ?? [])].find((el) => el.id === id)?.scrollIntoView({ block: 'start' });
              return;
            }
            if (kind === 'relative-document') {
              const resolved = resolveRelativeDocumentPath(url, filePath);
              if (resolved && onOpenRelativeDocumentRef.current) onOpenRelativeDocumentRef.current(resolved);
              else diagnosticLog.record('link-blocked');
              return;
            }
            if (kind === 'blocked') {
              diagnosticLog.record('link-blocked');
              return;
            }
            void openExternalUrl(url).catch(() => { /* 已记诊断，不抛 unhandled rejection */ });
          },
        },
        preview: {
          markdown: {
            // ISS-168 编辑器部分：Vditor 内置 sanitize 同样会过滤 svg。
            // 我们改在 IR DOM 写入后用 sanitizeIrDom 处理（见 after() /
            // input() / 外部 setValue useEffect）。这里保留 sanitize: true
            // 作为兜底（不影响编辑器 IR 渲染——IR 走的是 setValue innerHTML
            // 路径，preview 字段只影响 PreviewPane 调用），与 IR 流程无关。
            sanitize: true,
          },
          // path:'' 是关键：抑制 vditor 默认从 CDN 加载 content-theme CSS
          // （默认 path = ${CDN}/dist/css/content-theme）。current 在空 path
          // 下是死配置（vditor setContentTheme 对空 path 直接 return，异步
          // 渲染器读的是顶层 options.theme）——编辑器视觉主题完全由根节点
          // CSS 变量驱动（AppLayout ISS-191）。因此 themePreset.isDark 不再
          // 进本 effect 依赖：v0.7.0 曾据此整销毁重建 Vditor，导致切外观
          // 卡顿且丢失滚动位置/光标/撤销历史，而重建无任何价值收益。
          theme: {
            current: 'light',
            path: '',
          },
          hljs: {
            enable: true,
            style: 'github',
            lineNumber: false,
          },
        },
        after() {
          if (cancelled) return;

          // #202: install on this instance only; never enable Protyle globally.
          // Rebuild the initial undo baseline only if its ordinary text needs
          // compatibility rendering. No source edit or dirty notification.
          const lute = editor.vditor.lute;
          if (lute && installCjkStrongIrCompatibility(lute)) {
            const ir = getIrElement(editor);
            if (ir && renderCjkStrongInIr(ir.innerHTML) !== ir.innerHTML) {
              // Native setValue uses enableInput:false. Do not open a dirty
              // suppression window here: it could swallow the user's first key.
              editor.setValue(latestSource.current, true);
            }
          }

          const initial = classifyHtmlTableBlocks(latestSource.current);
          lastComplexBlocksRef.current = initial.complex;
          /* setValue already triggers after() once internally, but the first
             build may run before our ref is set. Locking here is idempotent. */
          queueMicrotask(() => {
            if (cancelled) return;
            // ISS-168 编辑器部分：先 sanitize IR DOM（让 svg 保留 / script
            // 与 onerror 剥离），再锁复杂表格（避免 sanitize 写入 innerHTML
            // 破坏已锁的 table 的 contenteditable=false）。try/finally 防止
            // DOMException 让 sanitizingRef 卡死（ISS-170 review follow-up）。
            sanitizingRef.current = true;
            try {
              const sanitized = sanitizeIrDom(editor, latestSource.current);
              sanitizingRef.current = false;
              lockComplexTables();
              const host = hostRef.current;
              if (host) {
                void resolveLocalImages(host, filePath);
                applyLazyLoadingToRemoteImages(host);
              }
              if (sanitized.sourceChanged) emitEditorValueIfChanged(editor);
            } catch (error) {
              sanitizingRef.current = false;
              console.error('[Folia] after() queueMicrotask sanitize 失败:', error);
            } finally {
              initializingRef.current = false;
            }
          });

          diagnosticLog.record('editor-ready', { tabId: documentId, mode: 'wysiwyg' });
          setPhase('ready');

          // 如果在 editor 就绪前有 [source] effect 尝试更新内容但被跳过，
          // 这里补偿应用缓存的内容
          const pending = pendingSourceRef.current;
          if (pending !== null) {
            pendingSourceRef.current = null;
            const currentValue = editor.getValue();
            if (currentValue !== pending) {
              const valueEpoch = ++externalValueEpoch.current;
              applyingExternalValue.current = true;
              lastComplexBlocksRef.current = classifyHtmlTableBlocks(pending).complex;
              // ISS-189：包抑制窗口让 Vditor 的 markdownUpdated 防抖（200ms）
              // 后续派发的 input 回调不触发父组件 onChange → dirty 不误亮。
              applyWithSuppression(() => {
                editor.setValue(pending, true);
              });
              window.requestAnimationFrame(() => {
                // ISS-170 review follow-up：卸载竞态——cleanup 已
                // `editorRef.current?.destroy()` 并将 cancelled 置 true，
                // 但 RAF 回调捕获了 `editor` 闭包变量。若不在入口检查
                // cancelled，回调会在 destroyed Vditor 上调 getValue()
                // 抛 TypeError。
                if (cancelled || externalValueEpoch.current !== valueEpoch) return;
                applyingExternalValue.current = false;
                sanitizingRef.current = true;
                try {
                  const sanitized = sanitizeIrDom(editor, latestSource.current);
                  sanitizingRef.current = false;
                  lockComplexTables();
                  const host = hostRef.current;
                  if (host) {
                    void resolveLocalImages(host, filePath);
                    applyLazyLoadingToRemoteImages(host);
                  }
                  if (sanitized.sourceChanged) emitEditorValueIfChanged(editor);
                } catch (error) {
                  sanitizingRef.current = false;
                  console.error('[Folia] after() pending setValue sanitize 失败:', error);
                }
              });
            }
          }

          // ISS-94：新建空白文件时自动聚焦编辑器，光标直接进入可键盘输入。
          // 仅当内容为空（去除空白后）时触发——打开已有文档不抢焦点，让用户
          // 先浏览内容。用 focusedOnceRef 标记已 focus 过一次，防止 after()
          // 重入或后续重渲染反复抢焦点。注意：此时 cancelled 仍未翻转（本回调
          // 在 cancelled 检查之后进入），editor 已就绪，focus 是安全同步调用。
          if (!focusedOnceRef.current && latestSource.current.trim() === '') {
            focusedOnceRef.current = true;
            // 动态加载期间用户可能已经打开菜单或对话框，不覆盖后来取得的键盘焦点。
            if (document.activeElement?.closest('[role="menu"], [role="dialog"], [aria-modal="true"]')) return;
            try {
              editor.focus();
            } catch (error) {
              // focus 失败不应阻塞编辑器正常工作，静默降级
              console.error('[Folia] after() editor.focus 失败:', error);
            }
          }
        },
        input(value) {
          if (cancelled || initializingRef.current || applyingExternalValue.current || sanitizingRef.current) return;
          if (!userInteractedRef.current || (!pendingInput.current && !editorHasFocus(editor))) return;
          const publish = pendingInput.current && onUserInput ? onUserInput : onChange;
          pendingInput.current = false;

          // ISS-151: 每次 input 后安排折叠定时器。
          // 粘贴（insertText）不触发 keydown，所以需要在 input 中也安排折叠，
          // 避免粘贴 `**foo**` 后 marker 一直保持展开。
          // 现规则：折叠只看选区是否离开节点，光标仍在行内格式里时保持展开。
          if (collapseTimerRef.current !== null) {
            window.clearTimeout(collapseTimerRef.current);
          }
          collapseTimerRef.current = window.setTimeout(() => {
            collapseTimerRef.current = null;
            collapseMarkersOutsideSelection(editorRef.current);
          }, IR_MARKER_COLLAPSE_DELAY_MS);
          // ISS-76：标题节点的 `# ` marker 在文本之前；220ms 后再折叠会
          // 让用户看到 marker 从 0 宽渐变到可见宽的中间态，文本向右偏移
          // 导致光标视觉向后漂移一格再复位。下帧立即折叠标题节点，绕开
          // 这个视觉中间态；其他 marker（粗体/斜体的 `**` 等在文本两侧，
          // 展开不会让光标视觉位移）保留 220ms timer 的 UX。
          // 传入 cancelled getter：RAF 可能在卸载后触发，需读最新标志短路。
          scheduleImmediateHeadingCollapse(editor, () => cancelled);

          // ISS-168 编辑器部分：每次 input 回调先 sanitize IR DOM，
          // 保证用户输入/粘贴/拖入的 svg 保留、script/onerror 剥离。
          // sanitizeIrDom 写 innerHTML 不会触发 Vditor 的 input 回调
          // （innerHTML 直接赋值 vs execCommand insertHTML 路径不同），
          // 但为防御性仍然包在 sanitizingRef 里。try/finally 保证 DOMException
          // 不会让 sanitizingRef 永远卡在 true（ISS-170 review follow-up）。
          sanitizingRef.current = true;
          let sanitizeResult: SanitizeIrDomResult = { sourceChanged: false, securityChanged: false };
          try {
            sanitizeResult = sanitizeIrDom(editor, latestSource.current);
          } catch (error) {
            console.error('[Folia] input() sanitize 失败:', error);
          } finally {
            sanitizingRef.current = false;
          }

          // DEC-119 / ISS-179 Phase 2：用户输入 / 粘贴 / 拖入后重新解析
          // 新插入的相对路径图片，无需重开文档即可显示。
          // 外部 setValue 回调在入口处被拦截。
          const irEl = editorRef.current?.vditor.ir?.element;
          const host = irEl?.parentElement ?? null;
          if (host) {
            void resolveLocalImages(host, filePath);
            applyLazyLoadingToRemoteImages(host);
          }
          // ISS-69：仅在 securityChanged 时才用 editor.getValue() 覆盖
          // callback 参数 `value`。仅 sourceChanged（marker 源码被清洗，
          // 但用户实际 DOM 已反映删除）时直接采用 callback value，避免
          // 父组件反馈 setValue 重建整棵 IR DOM。原文的 `sanitized` 二
          // 元语义（任何 changed）已被 securityChanged 取代。
          const nextValue = sanitizeResult.securityChanged ? editor.getValue() : value;

          const complex = lastComplexBlocksRef.current;
          if (complex.length === 0) {
            publish(nextValue);
            return;
          }

          const nextBlocks = classifyHtmlTableBlocks(nextValue);
          let restored = nextValue;
          let touched = false;

          complex.forEach((original) => {
            // ISS-170 review follow-up：sanitize 命中时跳过 restore。
            // 锁的目的是「防止 Lute round-trip 改变 locked 表的 HTML」，
            // 不是「保留 DOMPurify 刚剥离的属性」。若 sanitize 已剥离
            // onclick/onerror 等，再把 `original.html`（可能含这些属性）
            // 反向注入等于让 sanitize 失效——XSS bypass。用 sanitize 后的
            // nextBlocks 状态为准，锁的语义降级为「保持结构」而非「保持
            // 字节级内容」。ISS-69 同步：判定改为 sourceChanged ||
            // securityChanged，任一为真都不可被 original.html 反向覆盖。
            if (sanitizeResult.sourceChanged || sanitizeResult.securityChanged) return;
            const next = nextBlocks.complex.find((candidate) => candidate.index === original.index)
              ?? nextBlocks.simple.find((candidate) => candidate.index === original.index);
            if (!next) {
              touched = true;
              restored = serviceReplaceHtmlTableBlock(restored, original.index, original.html);
              return;
            }
            if (next.html !== original.html) {
              touched = true;
              restored = serviceReplaceHtmlTableBlock(restored, original.index, original.html);
            }
          });

          if (touched) {
            const valueEpoch = ++externalValueEpoch.current;
            applyingExternalValue.current = true;
            // ISS-189：input() 复杂表 round-trip restore 写入属于「程序性写入」，
            // 应当走抑制窗口，避免被 markdownUpdated 200ms 防抖再次派发的 input
            // 回调误判为用户编辑、触发 dirty 误亮/自动保存误触发。
            applyWithSuppression(() => {
              editor.setValue(restored, true);
            });
            window.requestAnimationFrame(() => {
              // 卸载竞态：cleanup 已 destroy editor，cancelled=true 时直接返回。
              if (cancelled || externalValueEpoch.current !== valueEpoch) return;
              applyingExternalValue.current = false;
              sanitizingRef.current = true;
              try {
                const restoredSanitized = sanitizeIrDom(editor, latestSource.current);
                sanitizingRef.current = false;
                lockComplexTables();
                if (restoredSanitized.sourceChanged) emitEditorValueIfChanged(editor);
              } catch (error) {
                sanitizingRef.current = false;
                console.error('[Folia] input() restore 后 sanitize 失败:', error);
              }
            });
            publish(restored);
            return;
          }

          /* No complex table was touched, but the simple-table bucket may
             have changed structure (Lute may also normalize locked-table
             text). Refresh our cache from the actual current value to
             avoid drifting. */
          lastComplexBlocksRef.current = nextBlocks.complex;
          publish(nextValue);
        },
        keydown() {
          userInteractedRef.current = true;
          // 每次按键重置折叠定时器；到点后只折叠选区已离开的行内节点，
          // 光标仍在节点内时保持 marker 可见，便于直接编辑标记。
          if (collapseTimerRef.current !== null) {
            window.clearTimeout(collapseTimerRef.current);
          }
          collapseTimerRef.current = window.setTimeout(() => {
            collapseTimerRef.current = null;
            collapseMarkersOutsideSelection(editorRef.current);
          }, IR_MARKER_COLLAPSE_DELAY_MS);
          // ISS-76：方向键也会让 Vditor 给光标所在标题节点加 --expand，
          // 走和 input 同样的「marker 从 0 宽渐变可见宽 → 光标视觉漂移
          // → 220ms 后复位」路径。keydown 路径也要立即折叠标题。
          // 传入 cancelled getter：RAF 可能在卸载后触发，需读最新标志短路。
          scheduleImmediateHeadingCollapse(editor, () => cancelled);
        },
        blur(value) {
          if (pendingInput.current) options.input?.(value);
          if (collapseTimerRef.current !== null) {
            window.clearTimeout(collapseTimerRef.current);
            collapseTimerRef.current = null;
          }
          collapseExpandedMarkers(editorRef.current);
        },
      };
      const editor = new Vditor(hostRef.current, options);
      editorRef.current = editor;
      inputPublisherRef.current = options.input ?? null;
      if (flushInputRef) {
        flushInputRef.current = () => {
          if (cancelled || !pendingInput.current) return;
          // 保存快捷键、窗口关闭和 pagehide 都可能先于 blur / 防抖回调。
          // 在调用方读取会话快照前完成同一条清洗、锁表和 React 状态更新链。
          flushSync(() => options.input?.(editor.getValue()));
          if (!pendingInput.current) userInteractedRef.current = false;
        };
      }
      // ISS-228：编辑器就绪，向外壳上报撤销/重做 API。
      onHistoryApiChangeRef.current?.(createVditorHistoryApi(editor));
      // 监听已有标题的 class 变化及整块重建的新标题；编辑边界单独处理。
      const irEl = getIrElement(editor);
      if (irEl) {
        const disconnectExpand = setupHeadingExpandGuard(irEl, () => {
          // A stale inline timer must never close an editable block.
          if (collapseTimerRef.current !== null) {
            window.clearTimeout(collapseTimerRef.current);
          }
          collapseTimerRef.current = window.setTimeout(() => {
            collapseTimerRef.current = null;
            collapseMarkersOutsideSelection(editorRef.current);
          }, IR_MARKER_COLLAPSE_DELAY_MS);
        });
        const disconnectInput = installHeadingInputBoundary(irEl);
        // 选区变化时立即按「选区是否仍在节点内」折叠：点击进入粗体保持展开，
        // 点走、方向键移出、选区跨段落时立刻收起，不等输入停顿定时器。
        const handleSelectionChange = () => {
          if (cancelled) return;
          collapseMarkersOutsideSelection(editorRef.current);
        };
        document.addEventListener('selectionchange', handleSelectionChange);
        disconnectHeadingGuardRef.current = () => {
          document.removeEventListener('selectionchange', handleSelectionChange);
          disconnectInput();
          disconnectExpand();
        };
      }
    }).catch((error) => {
      diagnosticLog.record('editor-error', { tabId: documentId, mode: 'wysiwyg' });
      console.error('[Folia] Vditor 初始化失败:', error);
      initializingRef.current = false;
      if (!cancelled) {
        setPhase('error');
      }
    });

    return () => {
      // 面板被错误边界卸载时不会再有 blur 或防抖回调。先同步交出待上报的输入，
      // 沿用 input 回调里的清洗和发布链；清理阶段不使用 flushSync。
      const pendingEditor = editorRef.current;
      if (pendingInput.current && !cancelled && userInteractedRef.current && pendingEditor) {
        try {
          inputPublisherRef.current?.(pendingEditor.getValue());
        } catch (error) {
          console.error('[Folia] 卸载前补提输入失败:', (error as Error)?.name);
        }
      }
      cancelled = true;
      pendingInput.current = false;
      if (flushInputRef) flushInputRef.current = null;
      host.removeEventListener('input', markInput, true);
      host.removeEventListener('beforeinput', markUserInteracted, true);
      host.removeEventListener('paste', markUserInteracted, true);
      host.removeEventListener('drop', markUserInteracted, true);
      host.removeEventListener('paste', pasteHandler);
      host.removeEventListener('drop', dropHandler);
      host.removeEventListener('copy', copyHandler);
      host.removeEventListener('dblclick', dblClickWordSelect, true);
      if (collapseTimerRef.current !== null) {
        window.clearTimeout(collapseTimerRef.current);
        collapseTimerRef.current = null;
      }
      // ISS-106：先断开标题 --expand 守卫，避免 destroy 触发的 DOM 变化被 observer 捕捉
      if (disconnectHeadingGuardRef.current) {
        disconnectHeadingGuardRef.current();
        disconnectHeadingGuardRef.current = null;
      }
      editorRef.current?.destroy();
      editorRef.current = null;
      // ISS-228：编辑器销毁，撤销/重做 API 随之失效。
      onHistoryApiChangeRef.current?.(null);
      lastComplexBlocksRef.current = [];
      pendingSourceRef.current = null;
      initializingRef.current = false;
      applyingExternalValue.current = false;
      sanitizingRef.current = false;
      userInteractedRef.current = false;
      // ISS-94：Vditor 按 filePath 变化销毁重建，重置 focus 标记让新空白文件可再次 auto-focus
      focusedOnceRef.current = false;
    };
  }, [documentId, filePath, lockComplexTables, emitEditorValueIfChanged, onChange, onUserInput, flushInputRef, retryKey, handleImageFiles, handleTextPaste]);

  useEffect(() => {
    diagnosticLog.record('editor-source', { tabId: documentId, mode: 'wysiwyg' });
    const editor = editorRef.current;
    if (!editor) {
      // Editor 尚未就绪，缓存内容等 after() 回调中补偿应用
      pendingSourceRef.current = source;
      return;
    }

    const valueEpoch = ++externalValueEpoch.current;
    const currentValue = editor.getValue();
    if (currentValue === source) {
      // 规范化后的新 source 已在编辑器中；接管并释放旧写入的守卫，无需等待旧 RAF。
      applyingExternalValue.current = false;
      return;
    }

    pendingInput.current = false;
    applyingExternalValue.current = true;
    lastComplexBlocksRef.current = classifyHtmlTableBlocks(source).complex;
    // ISS-189：外部 source 更新走抑制窗口（ISS-188 的自动 reload 也命中此路径）。
    // 350ms > Vditor markdownUpdated 200ms 防抖，让 reload → setValue → input
    // 反馈环路不把 reload 内容标记为 dirty。
    applyWithSuppression(() => {
      editor.setValue(source, true);
    });
    window.requestAnimationFrame(() => {
      // ISS-170 review follow-up：卸载竞态 + sanitize 异常双重防护。
      // 注意：本 effect 不持有 Vditor init effect 的 `cancelled` 闭包，改用
      // editorRef.current === editor 判定——Vditor init effect cleanup 会把
      // editorRef.current 置 null，相当于跨 effect 的 cancelled 信号。
      if (editorRef.current !== editor || externalValueEpoch.current !== valueEpoch || latestSource.current !== source) return;
      applyingExternalValue.current = false;
      // ISS-168 编辑器部分：外部 setValue 完成后 sanitize IR DOM。
      sanitizingRef.current = true;
      try {
        const sanitized = sanitizeIrDom(editor, source);
        sanitizingRef.current = false;
        lockComplexTables();
        // ISS-187：外部 source 更新会通过 setValue() 重建整棵 IR DOM，
        // 先前写入的 Tauri asset URL 会随旧节点一起丢失。必须对新 DOM
        // 再解析一次本地相对资源，否则含 SVG sanitize / 会话同步等触发
        // 外部更新后，../../figures/... 图片只剩替代文字。
        const host = hostRef.current;
        if (host) {
          void resolveLocalImages(host, filePath);
          applyLazyLoadingToRemoteImages(host);
        }
        if (sanitized.sourceChanged) emitEditorValueIfChanged(editor);
      } catch (error) {
        sanitizingRef.current = false;
        console.error('[Folia] [source] useEffect sanitize 失败:', error);
      }
    });
  }, [source, documentId, filePath, lockComplexTables, emitEditorValueIfChanged]);

  /* Hover layer: when the user hovers a complex table, inject a small "view
     original" button at the top-right corner. The button is removed on
     mouseleave so it does not interfere with normal editing. */
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    if (!onViewComplexTable) return;

    const handleMouseOver = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const table = target.closest<HTMLTableElement>(`table[${FOLIA_LOCKED_ATTR}="${FOLIA_LOCKED_VALUE}"]`);
      if (!table) return;
      if (table.getAttribute(FOLIA_TRIGGER_ATTR) === 'true') return;

      table.setAttribute(FOLIA_TRIGGER_ATTR, 'true');
      table.classList.add('folia-locked-table--hover-bound');

      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'folia-html-table-viewer-trigger';
      button.title = t('htmlTableViewerTriggerTitle');
      button.setAttribute('aria-label', t('htmlTableViewerTriggerTitle'));
      button.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON_SIZE}" height="${ICON_SIZE}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="${ICON_STROKE_WIDTH}" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>`;
      button.addEventListener('mousedown', (mouseEvent) => {
        mouseEvent.preventDefault();
        mouseEvent.stopPropagation();
      });
      button.addEventListener('click', (clickEvent) => {
        clickEvent.preventDefault();
        clickEvent.stopPropagation();
        const currentValue = editorRef.current?.getValue() ?? source;
        const live = classifyHtmlTableBlocks(currentValue).complex;
        const fallbackIndex = Number(table.getAttribute('data-folia-locked-index') ?? '-1');
        const block = live.find((candidate) => candidate.index === fallbackIndex)
          ?? live[0]
          ?? lastComplexBlocksRef.current[0];
        if (block) {
          onViewComplexTable(block, table);
        }
      });
      table.style.position = table.style.position || 'relative';
      table.appendChild(button);
    };

    const handleMouseOut = (event: MouseEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const table = target.closest<HTMLTableElement>(`table[${FOLIA_LOCKED_ATTR}="${FOLIA_LOCKED_VALUE}"]`);
      if (!table) return;
      const next = event.relatedTarget;
      if (next instanceof Node && table.contains(next)) return;
      const trigger = table.querySelector<HTMLButtonElement>('.folia-html-table-viewer-trigger');
      trigger?.remove();
      table.removeAttribute(FOLIA_TRIGGER_ATTR);
      table.classList.remove('folia-locked-table--hover-bound');
    };

    host.addEventListener('mouseover', handleMouseOver);
    host.addEventListener('mouseout', handleMouseOut);
    return () => {
      host.removeEventListener('mouseover', handleMouseOver);
      host.removeEventListener('mouseout', handleMouseOut);
      host.querySelectorAll(`.folia-html-table-viewer-trigger`).forEach((node) => node.remove());
    };
  }, [onViewComplexTable, source, t]);

  /* ISS-190：代码块复制按钮（主 IR）。
   *
   * 挂载方式铁律：本 effect 调用的 attachCodeBlockCopy **绝不使用 MutationObserver**，
   * 仅用 mouseover/mouseout 委托 + scroll(capture) + ResizeObserver 做几何跟随（详见
   * codeBlockCopyService 顶部说明）。按钮挂在与 host 同级的 overlay 层，不进入 Vditor
   * IR DOM，避免污染 editor.getValue() 的 Lute 反序列化结果。
   *
   * labels 随 locale 变化时重新挂载（cleanup 移除旧按钮 / 监听）。host 与 overlay 均
   * 由 ref 持有，挂载后稳定；首次 render 后即可 attach——Vditor 未就绪时无 pre>code，
   * 按钮 simply 永不显示，待 Vditor 渲染出代码块后 mouseover 自动命中。 */
  const codeCopyLabels = useMemo<CodeCopyLabels>(
    () => ({
      buttonTitle: t('codeBlockCopyLabel'),
      defaultText: t('codeBlockCopyDefault'),
      copiedText: t('codeBlockCopied'),
      failedText: t('codeBlockCopyFailed'),
    }),
    [t],
  );
  useEffect(() => {
    const host = hostRef.current;
    const overlay = codeCopyOverlayRef.current;
    if (!host || !overlay) return undefined;
    return attachCodeBlockCopy(host, overlay, codeCopyLabels);
  }, [codeCopyLabels]);

  // ISS-217：banner 重试——同元素改写为唯一 URL 强制重新请求（无 query
  // 时 ?folioRetry=N；带 query 走 remove→RAF 恢复，见服务实现）。
  // 匹配 0 个元素（图片已删除 / 文档已切换）时把该条诊断视为已解决并
  // 移除，避免死按钮。批量重试 = 对全部可重试 src 去重后逐个执行。
  const retryImageDiagnosticBySrc = useCallback((src: string) => {
    const host = hostRef.current;
    if (!host) return;
    if (retryRemoteImageByUrl(host, src) === 0) {
      setImageDiagnostics((prev) => prev.filter((d) => d.src !== src));
    }
  }, []);

  const retryAllImageDiagnostics = useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    const targets = Array.from(
      new Set(imageDiagnostics.filter(isRetryableImageDiagnostic).map((d) => d.src!)),
    );
    const resolved = new Set(targets.filter((src) => retryRemoteImageByUrl(host, src) === 0));
    setImageDiagnostics((prev) => prev.filter((d) => !resolved.has(d.src ?? '')));
  }, [imageDiagnostics]);

  // 错误状态：显示可见的错误信息和重试按钮
  if (phase === 'error') {
    return (
      <div className="wysiwyg-editor-pane wysiwyg-editor-pane--error">
        <div className="wysiwyg-editor-error">
          <p>{t('editorInitFailed')}</p>
          <button
            type="button"
            className="settings-action-button"
            onClick={() => { setPhase('loading'); setRetryKey((k) => k + 1); }}
          >
            {t('retryLabel')}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="wysiwyg-editor-pane" aria-label={t('editorAriaLabel')}>
      {localMediaWarning && <div role="status">{localMediaWarning}</div>}
      {imageDiagnostics.length > 0 && (
        <div className="wysiwyg-editor-diagnostics" data-testid="wysiwyg-editor-diagnostics">
          {imageDiagnostics.slice(0, MAX_VISIBLE_IMAGE_DIAGNOSTICS).map((d, i) => (
            <MediaPlaceholder
              key={`${d.code}-${d.message}-${i}`}
              code={d.code}
              message={d.message}
              lang={d.language}
              details={{ ...d, surface: 'editor' }}
              surface="editor"
              onRetry={isRetryableImageDiagnostic(d) ? () => retryImageDiagnosticBySrc(d.src!) : undefined}
            />
          ))}
          {imageDiagnostics.length > MAX_VISIBLE_IMAGE_DIAGNOSTICS && (
            <MediaPlaceholder
              key="image-diagnostics-summary"
              code="timeout"
              message={`还有 ${imageDiagnostics.length - MAX_VISIBLE_IMAGE_DIAGNOSTICS} 张图片仍在加载或已超时`}
              details={{
                code: 'timeout',
                message: 'summary',
                surface: 'editor',
                hidden: imageDiagnostics.slice(MAX_VISIBLE_IMAGE_DIAGNOSTICS),
              }}
              surface="editor"
              onRetry={retryAllImageDiagnostics}
            />
          )}
        </div>
      )}
      <div ref={hostRef} className="wysiwyg-editor-host" />
      {/* ISS-190：代码块复制按钮 overlay。pointer-events:none 让鼠标穿透到 IR DOM；
          按钮自身 pointer-events:auto 由 CSS 控制。绝不进入 host 内的 IR DOM。 */}
      <div ref={codeCopyOverlayRef} className="folia-code-copy-overlay" aria-hidden="true" />
    </div>
  );
}
