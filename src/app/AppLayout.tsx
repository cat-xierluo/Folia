import { diagnosticLog } from '../services/diagnosticLog';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from 'react';

import { flushSync } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { getCurrentWindow } from '@tauri-apps/api/window';
import type { TocItem, OpenedFile } from '../types/document';
import { hasExternalConflict, type Tab } from '../types/session';
import type { EditorHistoryApi } from '../types/editor';
import {
  bindRenderedTocHeadings,
  extractMarkdownToc,
  scrollTocHeadingIntoView,
} from '../services/tocService';
import {
  getExportPresetConfig,
  getLastOpenedPath,
  resolvePreviewFontFamily,
  resolvePreviewHeadingFontFamily,
  setLastOpenedPath,
  updateSettings,
} from '../services/settingsService';
import { firstOpenableDocumentPath, isOpenableDocumentPath } from '../services/fileDrop';
import { useSettings } from '../hooks/useSettings';
import {
  categorizeUpdateError,
  checkForAppUpdate,
  downloadAppUpdate,
  installDownloadedAppUpdate,
  type UpdateCheckResult,
  type UpdateSource,
} from '../services/updateService';
import { scheduleDelayedAutoUpdateCheck } from '../services/autoUpdateScheduler';
import { translate } from '../services/i18n';
import { revealPathInFileExplorer } from '../services/fileLocationService';
import { isSuppressed } from '../services/dirtySuppression';
import { onWatchChanged, watchFile, unwatchFile } from '../services/fileWatchService';
import { isSuspiciousEmptyReload } from '../services/reloadGuard';
import type { HtmlTableBlock } from '../services/htmlTableBlockService';
import { ImageAssetStoreProvider } from '../context/ImageAssetStoreProvider';
import { ImageAssetStore } from '../services/imageAssetService';
import { captureWordPendingImages, PendingWordImageError, pendingWordImageMessageKey } from '../services/word/pendingImage';
import { hasPendingManagedImage } from '../services/markdownImagePathNormalizer';
import {
  persistPendingImageAssets,
  replaceBlobUrlsWithRelativePaths,
} from '../services/imageAssetPersistenceService';
// ISS-191（Wave 2-A）：从 Wave 1 契约层读 ThemePreset，注入到根 div + <style data-folia-theme>。
// 应用层只读不算改 services；详见 docs/plans/2026-08-14-iss191-theme-system-design.md 第 5/7 节。
import {
  getThemePresetDefinition,
  DEFAULT_THEME_ID,
  type ThemePreset,
} from '../services/themePresets';
import { Toolbar } from '../components/Toolbar';
import { PaneBoundary } from '../components/PaneBoundary';
import { lazyPane } from '../components/lazyPane';
import { StatusBar } from '../components/StatusBar';
import { FloatingToc } from '../components/FloatingToc';
import { TabBar } from '../components/TabBar';
import type { TabDragPayload } from '../components/tabDragPayload';
import { RecentFilesPage } from '../components/RecentFilesPage';
import { ContextMenu } from '../components/ContextMenu';
import { ConfirmCloseDialog, type ConfirmCloseResult } from '../components/ConfirmCloseDialog';
import { SettingsPage } from '../components/SettingsPage';
import type { SourceHeadingScrollRequest, SourceHistory } from '../components/EditorPane';
import { useSession } from '../hooks/useSession';
import { detectCurrentWindowLabel, requestMergeBack } from '../services/tabWindowService';

// 旧版降级会话可能同时带 dirty 与空占位内容。未读回正文时，任何保存入口都不能写它。
function needsFileRead(tab: Tab | undefined): boolean {
  return !!tab && !tab.draftPersisted && !!tab.file.path && !tab.file.content
    && !(tab.file.fileType === 'docx' && tab.file.docxHtml !== undefined);
}

const MAIN_PANE_MIN_WIDTH = 480;
const RIGHT_PANEL_MIN_WIDTH = 360;
const RIGHT_PANEL_MAX_WIDTH = 760;
const PANEL_RESIZER_WIDTH = 9;
const TOC_MIN_WIDTH = 200;
const TOC_MAX_WIDTH = 480;
const COMPACT_MAIN_MIN_WIDTH = 400;

const EditorPane = lazyPane(
  'EditorPane', async () => (await import('../components/EditorPane')).EditorPane,
  <div className="editor-pane lazy-pane"><span>源码编辑器加载中</span></div>,
);

const WysiwygEditorPane = lazyPane(
  'WysiwygEditorPane', async () => (await import('../components/WysiwygEditorPane')).WysiwygEditorPane,
  <div className="wysiwyg-editor-pane lazy-pane"><span>所见即所得编辑器加载中</span></div>,
);

// ISS-180 闭合（DEC-124 决策 3）：SettingsPage 外壳改为静态导入。仅 7 个非默认
// section 仍走按需 lazy，确保从 `AppLayout` 顶层抛出 React 树时，外层 SettingsPage
// 已经同帧就位——不再有外层 `<Suspense fallback>` 把低对比骨架以"首帧"形态提交给
// 用户。GeneralSection 已在 SettingsPage 内部静态导入（v0.6.0 续修），无须再预热。
//
// 直接静态 import 7 个 helper——`preloadSections.ts` 已经被 SettingsPage 静态
// 引入，AppLayout 也静态引入不会引入额外 chunk；helper 函数体内部仍有
// `import('./EditorSection')` 等动态 import（chunk 拆分由 section 自身决定），
// 这里只是 fire-and-forget 提前并行抓取它们。
import {
  preloadAppearanceSection,
  preloadEditorSection,
  preloadExportSection,
  preloadHtmlExportSection,
  preloadLicenseSection,
  preloadPreviewSection,
  preloadAboutSection,
} from '../components/settings/preloadSections';

function preloadNonDefaultSettingsSections() {
  if (import.meta.env.MODE === 'test') return;
  void Promise.all([
    preloadEditorSection(),
    preloadPreviewSection(),
    preloadAppearanceSection(),
    preloadExportSection(),
    preloadHtmlExportSection(),
    preloadLicenseSection(),
    preloadAboutSection(),
  ]);
}

const DocxPreviewPane = lazyPane(
  'DocxPreviewPane', async () => (await import('../components/DocxPreviewPane')).DocxPreviewPane,
  <div className="preview-shell" />,
);

function LoadingPreview({ mode }: { mode: 'word' | 'wechat' | 'html' }) {
  const { locale } = useSettings();
  if (mode === 'html') {
    return <div className="html-presentation-pane lazy-pane" aria-busy="true" aria-label={translate(locale, 'htmlPresentationAria')} />;
  }
  const label = mode === 'word' ? 'wordPreviewAria' : 'wechatPreviewAria';
  return <aside className={`${mode}-preview-panel`} aria-busy="true" aria-label={translate(locale, label)} />;
}

const WordPaperPreviewPane = lazyPane(
  'WordPaperPreviewPane', async () => (await import('../components/WordPaperPreviewPane')).WordPaperPreviewPane,
  <LoadingPreview mode="word" />,
);

const WechatPreviewPane = lazyPane(
  'WechatPreviewPane', async () => (await import('../components/WechatPreviewPane')).WechatPreviewPane,
  <LoadingPreview mode="wechat" />,
);

const HtmlPresentationPane = lazyPane(
  'HtmlPresentationPane', async () => (await import('../components/HtmlPresentationPane')).HtmlPresentationPane,
  <LoadingPreview mode="html" />,
);

const HtmlTableViewerOverlay = lazyPane(
  'HtmlTableViewerOverlay', async () => (await import('../components/HtmlTableViewerOverlay')).HtmlTableViewerOverlay,
);

type AvailableUpdate = Extract<UpdateCheckResult, { status: 'available' }>;
type UpdateInstallState =
  | { phase: 'idle' }
  | { phase: 'downloading'; source: UpdateSource; update: AvailableUpdate; percent: number }
  | { phase: 'ready'; source: UpdateSource; update: AvailableUpdate }
  | { phase: 'installing'; source: UpdateSource; update: AvailableUpdate }
  | { phase: 'error'; source: UpdateSource; update?: AvailableUpdate; message: string };

/**
 * ISS-72：下载卡死兜底。给下载流程一个绝对超时——若 Rust 端 `plugin:updater|download`
 * 因网络 chunk timeout 未触发或 Channel 漏发 Finished 事件而永远不 resolve，
 * 这里超时后强制切到 `error` 状态，避免界面永久停留在"下载中"。
 */
const UPDATE_DOWNLOAD_TIMEOUT_MS = 5 * 60 * 1000;

// SettingsPageFallback 已删除（ISS-180 闭合）：外壳静态化后，外层不再需要
// `<Suspense fallback>`。SettingsPage 内部 7 个非默认 section 的 `<Suspense>`
// 仍保留，负责按需显示单个 tab 的"正在加载"过渡，避免切换 tab 短暂空白。

// TOC 提取需要按行扫描全文并维护 code fence 状态；编辑超长文档时每键都跑会卡顿，
// 故把 TOC 刷新防抖到输入停顿后执行（ISS-159）。文件内容本身仍每键同步落盘/保存。
const TOC_REFRESH_DEBOUNCE_MS = 150;

// ISS-112：切回文档时恢复滚动位置的重试次数。编辑器（CodeMirror / Vditor）在
// tab 切换或从欢迎页切回时会重建滚动容器，内容渲染到 scrollHeight 足以容纳目标
// scrollTop 可能需要数帧（Vditor 异步初始化 + 动态 import）。20 帧 ≈ 330ms @60fps
// 覆盖典型初始化耗时；超出后放弃恢复，避免无限重试。
const SCROLL_RESTORE_MAX_ATTEMPTS = 20;
// 恢复精度容差（px）：当 |scrollTop - target| <= 此值时视为恢复成功。浏览器可能
// 将 scrollTop 量化到设备像素边界，精确比较会误判失败。
const SCROLL_RESTORE_TOLERANCE_PX = 4;

/**
 * ISS-112：查找主内容区当前编辑器的实际滚动容器。
 *
 * - 源码模式：CodeMirror 6 的 `.cm-scroller`（唯一、稳定）。
 * - 所见即所得模式：Vditor IR 模式 `.vditor-ir > .vditor-reset`（`<pre>` 元素，
 *   Vditor 自带 CSS 给它 `height:100%; overflow:auto`）。不用泛化的
 *   `.vditor-reset`——Vditor 内部还有 SV 模式 / preview 面板的 `.vditor-reset`，
 *   会匹配到错误元素。
 *
 * 返回 null 表示编辑器尚未挂载（如正在加载 lazy chunk 或停在欢迎页）。
 */
function findEditorScroller(root: HTMLElement): HTMLElement | null {
  const cmScroller = root.querySelector<HTMLElement>('.cm-scroller');
  if (cmScroller) return cmScroller;
  const irScroller = root.querySelector<HTMLElement>('.vditor-ir > .vditor-reset');
  if (irScroller) return irScroller;
  return null;
}

// ISS-72 / ISS-84：把 Rust 端原始错误分类映射到本地化文案。fallback 仍展示原文便于排查。
// 归类逻辑与检查更新路径共用 updateService.categorizeUpdateError（#84 要求三条路径共用一套）。
function toUpdateErrorMessage(
  error: unknown,
  locale: Parameters<typeof translate>[0],
  t: (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) => string,
): string {
  void locale; // locale 已通过闭包 t 传入，这里仅为可读性占位。
  const raw = error instanceof Error ? error.message
    : typeof error === 'string' ? error
    : '';
  switch (categorizeUpdateError(error)) {
    case 'timeout':
      return t('updateErrorTimeout');
    case 'network':
      return t('updateErrorNetwork');
    case 'signature':
      return t('updateErrorSignature');
    case 'install':
      return t('updateErrorInstall');
    default:
      return t('updateErrorGeneric', { message: raw || '未知错误' });
  }
}

export function AppLayout() {
  const settings = useSettings();
  // #202：偏好在启动时取样；运行中开启不能突然恢复旧文件。
  const [restorePreviousSession] = useState(() => settings.reopenLastFile);
  const isTauriRuntime = '__TAURI_INTERNALS__' in window;
  // ISS-72：t 加 useCallback 让 deps 引用稳定（避免 startBackgroundUpdateDownload /
  // handleRestartUpdate 的 useCallback deps 在每次 render 都变）。
  const t = useCallback(
    (key: Parameters<typeof translate>[1], params?: Record<string, string | number>) =>
      translate(settings.locale, key, params),
    [settings.locale],
  );
  const reopenAttempted = useRef(false);
  // ISS-200:关窗确认流防重入标志。必须用 ref 而非 effect 局部 let——
  // 守卫 effect 的 deps 含 tabs/handleSave,dirty 弹窗期间 autosave 改变
  // tabs 会重绑 effect,局部变量随之重置,第二条关闭流可并发进入
  // (孤儿 promise:旧弹窗的 resolve 再也等不到)。ref 跨重绑存活。
  const closingRef = useRef(false);
  const updateDownloadVersionRef = useRef<string | null>(null);
  // ISS-99：per-attempt 单调令牌。Tauri updater 的 update.download 无法中途取消,
  // 超时/重试后旧尝试的 onProgress 仍挂在跑着的 Rust 下载流上,会继续发 Progress。
  // version 守卫无法区分同版本的两次尝试,故用 attempt 令牌标识「当前有效尝试」,
  // 新尝试开始后旧尝试的回调一律忽略事件,避免进度交错回退(1%→22%→2%→23%)。
  const updateAttemptRef = useRef(0);
  // ISS-72：当前下载的取消句柄（虽然 Tauri JS SDK 不支持 abort，仅用于防御性
  // 重入 + 在 finally 中清理 ref，避免 stale controller 残留）。
  const downloadAbortRef = useRef<AbortController | null>(null);
  const mainContentRef = useRef<HTMLDivElement>(null);
  // 防抖挂起的 TOC 刷新定时器；卸载时清掉，避免 stale setToc（ISS-159）。
  const tocRefreshTimerRef = useRef<number | null>(null);
  // ISS-112：per-tab scrollTop 缓存（tabId → scrollTop）。不持久化——仅运行期
  // 在当前窗口内有效，重启 / 跨窗口 tear-off 不传递（跨窗口 scroll 恢复属后续增强）。
  const scrollPositionsRef = useRef<Map<string, number>>(new Map());
  const [sourceHistory] = useState<SourceHistory>(() => new Map());
  // 当前正在跟踪滚动位置的 tabId（通常 = activeTabId，但放在 ref 中让 scroll
  // 监听器——只绑定一次——始终读到最新值，无需随 tab 切换重新 add/remove listener）。
  const trackedTabIdRef = useRef<string>('');
  // 恢复期间抑制 scroll 事件写回缓存。编辑器在 tab 切换时会通过 setValue / 重建
  // 触发 scrollTop 归零的 scroll 事件，若不抑制会把目标 tab 的缓存覆盖为 0。
  const suppressScrollSaveRef = useRef(false);
  // 取消挂起的 TOC 防抖刷新：打开新文件 / 卸载时调用，避免上一个文件的过期 setToc 覆盖新文件大纲（ISS-159）。
  const cancelPendingTocRefresh = useCallback(() => {
    if (tocRefreshTimerRef.current !== null) {
      window.clearTimeout(tocRefreshTimerRef.current);
      tocRefreshTimerRef.current = null;
    }
  }, []);
  // 图片字节归当前窗口所有。跨窗口发送前先接收尚未上报的正文，再检查实际引用。
  const imageAssetStore = useMemo(() => new ImageAssetStore(), []);
  const sessionTabsRef = useRef<Tab[]>([]);
  const flushInputRef = useRef<(() => void) | null>(null);
  const prepareTransfer = useCallback((id: string) => {
    flushInputRef.current?.();
    const file = sessionTabsRef.current.find((tab) => tab.id === id)?.file;
    if (!file) return false;
    if (!file.content.includes('blob:') || !imageAssetStore.list().some(
      (asset) => asset.objectUrl && file.content.includes(asset.objectUrl),
    )) return true;
    void import('@tauri-apps/plugin-dialog')
      .then(({ message }) => message(t('imageTransferRequiresSave'), { kind: 'warning' }))
      .catch(() => {});
    return false;
  }, [imageAssetStore, t]);
  const flushEditor = useCallback(() => flushInputRef.current?.(), []);
  // 连续通知或窗口回收未必会改变 file 对象或冲突标志，按路径单独跟踪版本。
  const externalVersions = useRef(new Map<string, symbol>());
  const noteExternalChange = useCallback((path: string) => {
    externalVersions.current.set(path, Symbol());
  }, []);
  const session = useSession(restorePreviousSession, prepareTransfer, flushEditor, noteExternalChange);
  const {
    activeFile: file,
    activeTab,
    openInNewTab,
    newDraft,
    closeTab,
    prepareWindowClose,
    cancelWindowClose,
    activeTabId,
    updateFile,
    setExternalChange,
    replaceFileIfUnchanged,
    updateActiveTabMeta,
    tearOffViaDrag,
  } = session;
  useEffect(() => {
    for (const [id, saved] of sourceHistory) {
      const tab = session.tabs.find((item) => item.id === id);
      if (!tab || tab.file.path !== saved.path || tab.file.content !== saved.content) {
        sourceHistory.delete(id);
      }
    }
  }, [session.tabs, sourceHistory]);
  // ISS-188 MAJOR-2：跟踪最新 activeTabId，让异步 reload（await openPath）后
  // 能校验「期间用户是否切走了 tab」，避免把 tab-A 的磁盘内容写到 tab-B。
  const activeTabIdRef = useRef(activeTabId);
  useEffect(() => {
    activeTabIdRef.current = activeTabId;
  }, [activeTabId]);
  useEffect(() => {
    // 先接收 Vditor 尚未上报的编辑，再由 useSession 写入快照。
    const flush = () => flushInputRef.current?.();
    window.addEventListener('pagehide', flush, true);
    window.addEventListener('beforeunload', flush, true);
    return () => {
      window.removeEventListener('pagehide', flush, true);
      window.removeEventListener('beforeunload', flush, true);
    };
  }, []);
  // 冲突和文件一起归属标签。同步提交保证当前事件内的移交、卸载或异步保存
  // 都能从同一份会话快照看到保护，不能只等下一次渲染才阻止写入。
  const guardTabs = useCallback((tabs: Tab[], cleanStatus: 'verify' | 'conflict' = 'conflict') => {
    if (!tabs.length) return;
    flushSync(() => {
      for (const tab of tabs) setExternalChange(tab.id, tab.file.path, tab.file.dirty ? 'conflict' : cleanStatus);
    });
  }, [setExternalChange]);
  useLayoutEffect(() => {
    sessionTabsRef.current = session.tabs;
  }, [session.tabs]);
  // Issue #68：保存确认对话框挂载状态。resolve 由 confirmCloseDirty 触发——
  // 它返回一个 Promise，把 resolve 回调暂存到 state，用户点按钮时回调兑现。
  const [pendingClose, setPendingClose] = useState<{
    fileName: string;
    resolve: (result: ConfirmCloseResult) => void;
  } | null>(null);
  // 同一时刻只允许一个关闭确认。快捷键和原生关窗事件可能先于 React
  // 下一次渲染到达；用同步 ref 拒绝后来的请求，不能替换原 Promise。
  const pendingCloseRef = useRef<typeof pendingClose>(null);
  const confirmCloseDirty = useCallback((fileName: string) => {
    if (pendingCloseRef.current) return Promise.resolve<ConfirmCloseResult>('cancel');
    return new Promise<ConfirmCloseResult>((resolve) => {
      const request = { fileName, resolve };
      pendingCloseRef.current = request;
      setPendingClose(request);
    });
  }, []);
  const resolveClose = useCallback((request: NonNullable<typeof pendingClose>, result: ConfirmCloseResult) => {
    // 过期按钮/事件不得兑现新的请求。
    if (pendingCloseRef.current !== request) return;
    pendingCloseRef.current = null;
    setPendingClose(null);
    request.resolve(result);
  }, []);
  const windowLabel = useMemo(() => detectCurrentWindowLabel(), []);
  const isTearOffSupported = useMemo(
    () => '__TAURI_INTERNALS__' in window,
    [],
  );

  // ISS-164：从其他窗口拖到本窗口 tab bar 的 merge-back 请求。
  // 本窗口作为目标，emit tab:drop-requested 信号回源；源窗口 useSession 监听后
  // 会主动调用 mergeBackTab（携带完整 tab 数据），目标再 receiveTab。
  const handleMergeBackDrop = useCallback((payload: TabDragPayload) => {
    if (payload.sourceLabel === windowLabel) return;
    void requestMergeBack({
      tabId: payload.tabId,
      sourceLabel: payload.sourceLabel,
      targetLabel: windowLabel,
      dirty: payload.dirty,
    });
  }, [windowLabel]);

  // DEC-110：tear-off 按钮 + toolbar X 关闭按钮均已移除（用户反馈：与浏览器不一致）。
  // 关闭独立窗口走 OS 原生红绿灯 / 标题栏 X，Rust `OnCloseRequested` 自动回收 tab。
  // handleTearOff / closeCurrentTabWindow 之类的工具栏入口不再需要。
  // Lazy initializer：会话恢复或新建带内容标签时，立即从 activeTab.file.content 生成 TOC，
  // 避免首屏渲染时左侧大纲空白（旧实现是 useState([])，依赖后续 handleContentChange 防抖或
  // openPath 才能填上）。render-time 同步重置逻辑见下方 if 分支（ISS-163）。
  const [toc, setToc] = useState<TocItem[]>(() => {
    const initial = activeTab;
    return initial?.file.fileType === 'docx' ? [] : extractMarkdownToc(initial?.file.content ?? '');
  });
  // 跟踪最近一次已为其生成 TOC 的 activeTabId；切换 tab 时与当前 activeTabId 不一致
  // 就在 render 阶段同步重置 toc 与挂起的防抖刷新（ISS-163）。详见下方 if 分支。
  const [lastTocTabId, setLastTocTabId] = useState(activeTabId);
  const [tocSessionPinned, setTocSessionPinned] = useState(false);
  const [activeTocIndex, setActiveTocIndex] = useState(0);
  const [settingsVisible, setSettingsVisible] = useState(false);
  const [contextMenu, setContextMenu] = useState<{ tabId: string; x: number; y: number } | null>(null);
  const editorMode = session.editorMode;
  const [sourceHeadingScrollRequest, setSourceHeadingScrollRequest] = useState<SourceHeadingScrollRequest>();
  const rightPanelMode = session.rightPanelMode;
  const [rightPanelWidth, setRightPanelWidth] = useState(460);
  // 固定大纲左侧栏宽度（默认与 CSS .floating-toc.pinned 的 260px 一致）。
  const [tocWidth, setTocWidth] = useState(260);
  const tocPinned = tocSessionPinned || settings.tocAlwaysPinned;
  const [viewportWidth, setViewportWidth] = useState(() => window.innerWidth);
  useEffect(() => {
    const handleResize = () => setViewportWidth(window.innerWidth);
    window.addEventListener('resize', handleResize);
    return () => window.removeEventListener('resize', handleResize);
  }, []);
  // 固定大纲和导出栏在默认 980px 窗口内仍保持并排。先压缩大纲显示宽度
  // （不改用户拖拽记忆值），再按剩余空间收紧正文宽度和内边距。
  const tocLayoutPinned = tocPinned && toc.length > 0;
  const preferredTocWidth = Math.min(tocWidth, viewportWidth * 0.4);
  const tocLayoutWidth = tocLayoutPinned && rightPanelMode !== 'none'
    ? Math.max(TOC_MIN_WIDTH, Math.min(
      preferredTocWidth,
      viewportWidth - COMPACT_MAIN_MIN_WIDTH - RIGHT_PANEL_MIN_WIDTH - 2 * PANEL_RESIZER_WIDTH,
    ))
    : preferredTocWidth;
  const mainPaneMinWidth = tocLayoutPinned && rightPanelMode !== 'none'
    ? Math.min(
      MAIN_PANE_MIN_WIDTH,
      viewportWidth - tocLayoutWidth - RIGHT_PANEL_MIN_WIDTH - 2 * PANEL_RESIZER_WIDTH,
    )
    : MAIN_PANE_MIN_WIDTH;
  const rightPanelLayoutWidth = rightPanelMode === 'none'
    ? rightPanelWidth
    : Math.max(RIGHT_PANEL_MIN_WIDTH, Math.min(
      rightPanelWidth,
      viewportWidth - (tocLayoutPinned ? tocLayoutWidth + PANEL_RESIZER_WIDTH : 0)
        - mainPaneMinWidth - PANEL_RESIZER_WIDTH,
    ));
  // 正在拖拽的面板：'toc' 固定大纲 / 'right' 右侧预览 / null 未拖拽。
  // main-content 的 is-resizing 统一管 user-select，两个手柄的 dragging 高亮各自判定，
  // 不能共用布尔——否则右侧预览与固定大纲同时存在时，拖一个另一个也进高亮态。
  const [resizingPanel, setResizingPanel] = useState<'toc' | 'right' | null>(null);
  const [htmlPresentationVisible, setHtmlPresentationVisible] = useState(false);
  const [htmlTableViewer, setHtmlTableViewer] = useState<{ block: HtmlTableBlock } | null>(null);
  const [systemOpenChecked, setSystemOpenChecked] = useState(!isTauriRuntime);
  const [updateState, setUpdateState] = useState<UpdateInstallState>({ phase: 'idle' });
  // ISS-228（Issue #186）：当前活动编辑器（WYSIWYG / 源码）上报的撤销/重做
  // API。两个编辑器均按标签 key 挂载，两者切换
  // 时旧的先报 null、新的再上报，AppLayout 只持有最新一份。
  const [historyApi, setHistoryApi] = useState<EditorHistoryApi | null>(null);

  // 切换 tab 时刷新左侧大纲（ISS-163）。React 19 推荐"render 中调整 state"模式：
  // 不放在 useEffect 里是因为 react-hooks/set-state-in-effect 不允许 effect 体内同步 setState，
  // 而且依赖 activeTab.file.content 会与 handleContentChange 的 150ms 防抖刷新生效顺序冲突。
  // 此处的 setLastTocTabId + setToc 在 render 内同步触发，React 会丢弃本帧并以新状态重渲染，
  // 不会造成级联渲染。
  if (lastTocTabId !== activeTabId) {
    setLastTocTabId(activeTabId);
    setSourceHeadingScrollRequest(undefined);
    setToc(activeTab?.file.fileType === 'docx' ? [] : extractMarkdownToc(activeTab?.file.content ?? ''));
  }

  // ISS-191：解析当前主题预设（内置 + 启用的自定义）。fallback builtin:light 由
  // Wave 1 的 getThemePresetDefinition 兜底：themeId 缺失 / 找不到 / 全停用都走 light。
  // 切换主题只需 settings.themeId 变化即可重渲，无需显式调度——useMemo 已串好依赖链。
  // ISS-216：builtin:classic 为内测主题——license 失效（过期/未激活）时运行时
  // 回退 light，防止「激活时选了古典 → 到期后仍继续用」。UI 层卡片锁定与之配套。
  const themePreset = useMemo<ThemePreset>(() => {
    const resolved = getThemePresetDefinition(settings.themeId || DEFAULT_THEME_ID, {
      customThemePresets: settings.customThemePresets ?? [],
      disabledThemePresetIds: settings.disabledThemePresetIds ?? [],
    });
    if (resolved.id === 'builtin:classic' && settings.license.status !== 'active') {
      return getThemePresetDefinition(DEFAULT_THEME_ID);
    }
    return resolved;
  }, [settings.themeId, settings.customThemePresets, settings.disabledThemePresetIds, settings.license.status]);
  // 内置主题 elementCss（古典等的元素规则）+ 自定义主题用户 CSS 都走 elementCss 通道
  // （listThemePresets 已把 customs 的 css 映射到 elementCss 字段）。
  const themeStyleCss = themePreset.elementCss ?? '';

  useEffect(() => {
    document.documentElement.dataset.theme = themePreset.isDark ? 'dark' : 'light';
    document.documentElement.style.colorScheme = themePreset.isDark ? 'dark' : 'light';
  }, [themePreset.isDark]);

  // 卸载时取消挂起的 TOC 防抖，避免离开后仍触发 stale setToc（ISS-159）。
  useEffect(() => {
    return () => cancelPendingTocRefresh();
  }, [cancelPendingTocRefresh]);

  // 切换 tab 时取消旧 tab 挂起的 TOC 防抖刷新（ISS-159 同款竞态 / ISS-163）：
  // render-time setToc 已经把大纲重置为新 tab 的标题，但旧 tab 的 handleContentChange
  // 若还有挂起的 150ms 定时器，到时仍会用旧 tab 的 content 覆盖新 tab 的大纲。
  // 此处仅操作 ref（取消定时器），不触发 setState，不与 render-time reset 冲突。
  useEffect(() => {
    cancelPendingTocRefresh();
  }, [activeTabId, cancelPendingTocRefresh]);

  // ISS-112：在 useLayoutEffect（早于任何 useEffect）中同步更新 trackedTabIdRef
  // 并抑制 scroll 写回。关键时序：子组件（EditorPane / WysiwygEditorPane）的
  // [source] / [filePath] useEffect 会调用 setValue / 重建 Vditor，使 scrollTop
  // 归零。useLayoutEffect 在所有 useEffect 之前跑（React 保证 layout effect 先于
  // passive effect），故 suppress 会在 setValue 的 scroll-to-0 事件之前生效。
  useLayoutEffect(() => {
    if (!activeTabId) return;
    const isInitial = trackedTabIdRef.current === '';
    trackedTabIdRef.current = activeTabId;
    // 首次挂载无 scroll 位置可恢复，不需要抑制；只在 tab 切换时抑制。
    if (!isInitial) {
      suppressScrollSaveRef.current = true;
    }
  }, [activeTabId]);

  // ISS-112：编辑器滚动位置的 per-tab 持续跟踪。
  // 在 mainContentRef 上以 capture 阶段监听 scroll 事件（scroll 事件不冒泡，但 capture
  // 阶段可以在祖先上捕获后代 scroller 的事件）。监听器只绑定一次（空依赖），通过 ref
  // 读取最新的 trackedTabId，避免随 tab 切换反复 add/remove listener。
  useEffect(() => {
    const root = mainContentRef.current;
    if (!root) return;

    const handleScroll = () => {
      if (suppressScrollSaveRef.current) return;
      const scroller = findEditorScroller(root);
      if (!scroller) return;
      scrollPositionsRef.current.set(trackedTabIdRef.current, scroller.scrollTop);
    };

    root.addEventListener('scroll', handleScroll, { capture: true, passive: true });
    return () => root.removeEventListener('scroll', handleScroll, { capture: true as const });
  }, []);

  // ISS-112：tab 切换时恢复目标 tab 的滚动位置。
  // 时序要点：
  //   1. render 阶段（上方 if 分支）已把 trackedTabIdRef 更新为新 activeTabId 并把
  //      suppressScrollSaveRef 设为 true——这一步早于任何 useEffect，确保子组件
  //      [source] / [filePath] effect 中 setValue 触发的 scroll-to-0 事件不会污染缓存。
  //   2. 本 effect deps=[activeTabId]，在子组件 effect 之后跑（React 保证子 effect
  //      先于父 effect），此时编辑器已对新内容执行 setValue / 重建，scrollTop 已归零。
  //   3. 滚动容器可能尚未就绪（编辑器从欢迎页切回时是重新挂载，lazy chunk 需要几帧
  //      加载），故用 rAF 重试直到 scrollTop 生效或超出 SCROLL_RESTORE_MAX_ATTEMPTS。
  useEffect(() => {
    const targetTop = scrollPositionsRef.current.get(activeTabId) ?? 0;

    // 无缓存（首次打开该 tab）或目标本就是顶部 → 无需恢复，直接放行 scroll 监听。
    if (targetTop === 0) {
      suppressScrollSaveRef.current = false;
      return;
    }

    let cancelled = false;
    let rafId = 0;
    let attempts = 0;
    let stableFrames = 0;

    const tryRestore = () => {
      if (cancelled) return;
      const root = mainContentRef.current;
      if (!root) {
        if (++attempts < SCROLL_RESTORE_MAX_ATTEMPTS) {
          rafId = window.requestAnimationFrame(tryRestore);
        } else {
          suppressScrollSaveRef.current = false;
        }
        return;
      }
      const scroller = findEditorScroller(root);
      if (!scroller) {
        // 编辑器尚未挂载（lazy chunk 加载中 / 欢迎页占位）。重试。
        if (++attempts < SCROLL_RESTORE_MAX_ATTEMPTS) {
          rafId = window.requestAnimationFrame(tryRestore);
        } else {
          suppressScrollSaveRef.current = false;
        }
        return;
      }
      // CodeMirror 先按估计行高布局，下一帧实测后会自动修正滚动锚点。
      // 同一帧赋值后马上回读无法证明恢复成功，需在后续帧验证已经稳定。
      if (Math.abs(scroller.scrollTop - targetTop) > SCROLL_RESTORE_TOLERANCE_PX) {
        scroller.scrollTop = targetTop;
        stableFrames = 0;
      } else if (++stableFrames >= 2) {
        suppressScrollSaveRef.current = false;
        return;
      }
      if (++attempts >= SCROLL_RESTORE_MAX_ATTEMPTS) {
        suppressScrollSaveRef.current = false;
        return;
      }
      rafId = window.requestAnimationFrame(tryRestore);
    };

    rafId = window.requestAnimationFrame(tryRestore);

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      // 注意：此处不释放 suppressScrollSaveRef。若 tab 快速连切（A→B→C），A 的
      // effect cleanup 取消 A 的 rAF 后，render 阶段已把 suppress 设为 true（B 的
      // render 先于本 cleanup）。若 cleanup 释放了 suppress，A→B 之间的 setValue
      // scroll 事件可能在 B 的 effect body 跑之前被监听器捕获。保持 suppress=true
      // 直到新 effect body 覆盖它更安全。组件卸载时监听器也一并拆除，suppress
      // 残留无副作用。
    };
  }, [activeTabId]);

  useEffect(() => {
    /* ISS-180 闭合：SettingsPage 外壳已静态导入。挂载时仅预热 7 个非默认
       section chunk，让用户点开设置后再切换 tab 不再需要等待 JS 解析。
       GeneralSection 已随外壳同步渲染，无需预热。 */
    preloadNonDefaultSettingsSections();
  }, []);

  const handleOpen = useCallback(async () => {
    const { openFile } = await import('../services/fileService');
    const opened = await openFile(settings.defaultEncoding);
    if (opened) {
      openInNewTab(opened);
      cancelPendingTocRefresh();
      setToc(extractMarkdownToc(opened.content));
      if (opened.path) setLastOpenedPath(opened.path);
      setHtmlPresentationVisible(false);
    }
  }, [settings.defaultEncoding, cancelPendingTocRefresh, openInNewTab]);

  // ISS-200:通用 IO 错误兜底——fileService 只对 oversized/denied-path 两类
  // 弹原生提示,其余(文件被移走/编码异常/磁盘满)此前全部 unhandled rejection、
  // 用户零反馈。这里统一弹原生 message(与 fileService 既有惯例同用
  // plugin-dialog + i18n),文案含动作名与错误摘要,不再静默。
  const notifyIoError = useCallback(async (action: 'open' | 'save' | 'export', error: unknown) => {
    // ISS-200 review MAJOR-1:fileService 对 oversized / denied-path 已弹原生
    // 提示后才 throw,这里跳过,避免同一错误连弹两个对话框。
    diagnosticLog.record('io-error', { tabId: activeTabIdRef.current });
    const { isAlreadyNotifiedFileError } = await import('../services/fileService');
    if (isAlreadyNotifiedFileError(error)) return;
    if (!isTauriRuntime) {
      console.error(`[ISS-200] ${action} failed:`, error);
      return;
    }
    try {
      const [{ message }, { getSettings }] = await Promise.all([
        import('@tauri-apps/plugin-dialog'),
        import('../services/settingsService'),
      ]);
      const locale = getSettings().locale;
      const detail = action === 'export' && error instanceof PendingWordImageError
        ? translate(locale, pendingWordImageMessageKey(error.problem)) + (error.lines.length ? ` (L${error.lines.join(', L')})` : '')
        : error instanceof Error ? error.message : String(error);
      const prefix = action === 'open' ? 'ioErrorOpenPrefix' : action === 'export' ? 'ioErrorExportPrefix' : 'ioErrorSavePrefix';
      await message(translate(locale, prefix) + detail, {
        title: translate(locale, 'ioErrorTitle'),
        kind: 'error',
      });
    } catch (notifyError) {
      // 提示本身失败(极端:dialog 插件不可用)只留日志,不再抛。
      console.error(`[ISS-200] ${action} failed and notify failed:`, error, notifyError);
    }
  }, [isTauriRuntime]);

  const handleOpenPath = useCallback(async (path: string) => {
    let opened;
    try {
      // ISS-200 review NIT-4:try 只包 IO 调用——后续 setState / TOC 提取等
      // 纯前端逻辑的异常不属于「打开文件失败」,不应弹 IO 提示。
      const { openPath } = await import('../services/fileService');
      opened = await openPath(path, settings.defaultEncoding);
    } catch (error) {
      // ISS-200:fileService 只弹 oversized/denied-path 两类,其余(文件被移走/
      // 编码异常/磁盘满)在此兜底,不再 unhandled rejection。
      await notifyIoError('open', error);
      return;
    }
    openInNewTab(opened);
    cancelPendingTocRefresh();
    setToc(opened.fileType === 'docx' ? [] : extractMarkdownToc(opened.content));
    setLastOpenedPath(path);
    setHtmlPresentationVisible(false);
  }, [settings.defaultEncoding, cancelPendingTocRefresh, openInNewTab, notifyIoError]);

  const handleOpenTransferCopy = async () => {
    const backup = session.transferBackup;
    if (!backup) return;
    let content = backup.file;
    if (needsFileRead(backup)) {
      try {
        const { openPath } = await import('../services/fileService');
        content = await openPath(backup.file.path, settings.defaultEncoding);
      } catch (error) {
        await notifyIoError('open', error);
        return;
      }
    }
    session.openTransferCopy(backup, content);
  };

  const prepareContent = useCallback(async (source: string, path: string) => {
    const { replacements, failures } = await persistPendingImageAssets(imageAssetStore, path, source);
    if (failures.length > 0) throw new Error(t('imageSaveFailed', { count: failures.length }));
    const content = replaceBlobUrlsWithRelativePaths(source, replacements);
    if (hasPendingManagedImage(content)) throw new Error(t('imageDraftMissing'));
    return content;
  }, [imageAssetStore, t]);

  // 只关联“正文未动，仅保存基准变化”的两个对象。排队中的下一次保存可以继续，
  // 真实输入、外部重读或另存换路径都会产生无关联的新对象，仍受原来的快照隔离。
  const saveRevisions = useRef(new WeakMap<OpenedFile, OpenedFile>());
  const latestSaveRevision = useCallback((file: OpenedFile) => {
    let next = saveRevisions.current.get(file);
    while (next) {
      file = next;
      next = saveRevisions.current.get(file);
    }
    return file;
  }, []);

  // 已写入原文件后，即使用户继续输入或撤销，也要让未保存标记反映磁盘上的新基准。
  // 另存到其他路径、换文件、外部冲突或已有更新的基准时，不把回执套在当前文档上。
  const applyWriteResult = useCallback((id: string, before: OpenedFile, written: OpenedFile) => {
    const tab = sessionTabsRef.current.find((item) => item.id === id);
    if (!tab || written === before) return;
    const current = tab.file;
    const expected = latestSaveRevision(before);
    if (current === before || current === expected) {
      replaceFileIfUnchanged(id, current, written);
      return;
    }
    if (!before.path || before.path !== written.path || current.path !== before.path || tab.pathInvalid
      || current.lastSavedContent !== expected.lastSavedContent || hasExternalConflict(tab)) return;
    const rebased = {
      ...current, lastSavedContent: written.content, diskBaseline: written.diskBaseline,
      dirty: current.content !== written.content,
    };
    saveRevisions.current.set(current, rebased);
    replaceFileIfUnchanged(id, current, rebased);
  }, [replaceFileIfUnchanged, latestSaveRevision]);

  // 写入已送至原生层时无法撤回。自己的写入也可能产生通知，只有确认当前
  // 磁盘仍为这次提交的正文，且核对期间没有再变，才接受这份回执。
  const matchesLatestDisk = useCallback(async (written: Pick<OpenedFile, 'path' | 'content' | 'diskBaseline'>) => {
    if (!written.diskBaseline) return false;
    const latest = externalVersions.current.get(written.path);
    const { matchesDiskVersion } = await import('../services/fileService');
    const matches = await matchesDiskVersion(written).catch(() => false);
    return matches && externalVersions.current.get(written.path) === latest;
  }, []);

  // 保存、另存为和关闭确认共用同一流程。选好目标路径后再准备图片，只提交一次正文。
  const saveTab = useCallback(async (target: Tab, saveAs = false): Promise<boolean> => {
    const { file: snapshot, id } = target;
    if (snapshot.fileType === 'docx' || needsFileRead(target)) return false;
    // 另存目标到打开选择器后才能确定。保留发起时所有已监听路径的版本，
    // 选定后只比较实际目标，覆盖选择、排队、图片准备和等待写入回执的时间。
    const versions = new Map(externalVersions.current);
    const changed = (path: string) => externalVersions.current.get(path) !== versions.get(path);
    try {
      const { saveFile, saveFileAs } = await import('../services/fileService');
      const write = saveAs || target.pathInvalid ? saveFileAs : saveFile;
      const isCurrent = () => {
        // 原生写入返回时可能有尚未经过 Vditor 防抖的输入。切换路径会重建编辑器，
        // 必须先上报这些输入，否则旧结果会把编辑器和修改标记一起重置。
        if (activeTabIdRef.current === id) flushInputRef.current?.();
        const current = sessionTabsRef.current.find((tab) => tab.id === id)?.file;
        return current === snapshot || current === latestSaveRevision(snapshot);
      };
      const updated = await write(snapshot, async (path, source) => {
        if (!isCurrent() || changed(path)) return null;
        const content = await prepareContent(source, path);
        return isCurrent() && !changed(path) ? content : null;
      });
      if (updated === snapshot || !updated.path) return false;
      if (changed(updated.path) && !await matchesLatestDisk(updated)) return false;
      // 等待对话框或写盘期间若又发生编辑，不用旧结果清除新草稿、解除冲突或关闭标签。
      if (!isCurrent()) {
        flushSync(() => applyWriteResult(id, snapshot, updated));
        return false;
      }
      flushSync(() => applyWriteResult(id, snapshot, updated));
      setLastOpenedPath(updated.path);
      return true;
    } catch (error) {
      await notifyIoError('save', error);
      return false;
    }
  }, [prepareContent, applyWriteResult, latestSaveRevision, matchesLatestDisk, notifyIoError]);

  const saveCurrent = useCallback((saveAs: boolean) => {
    flushInputRef.current?.();
    const target = sessionTabsRef.current.find((tab) => tab.id === activeTabId);
    return target ? saveTab(target, saveAs) : Promise.resolve(false);
  }, [activeTabId, saveTab]);
  const handleSave = useCallback(() => saveCurrent(false), [saveCurrent]);
  const handleSaveAs = useCallback(() => saveCurrent(true), [saveCurrent]);
  const saveDirtyTabById = useCallback(async (tabId: string) => {
    const target = sessionTabsRef.current.find((tab) => tab.id === tabId);
    if (!target) return false;
    return !target.file.dirty || saveTab(target);
  }, [saveTab]);

  const handleExportWord = useCallback(async () => {
    flushInputRef.current?.();
    const target = sessionTabsRef.current.find((tab) => tab.id === activeTabId);
    if (!target?.file.path || target.file.fileType === 'docx' || needsFileRead(target)) return;
    const snapshot = target.file;
    const pendingImages = captureWordPendingImages(imageAssetStore, snapshot.content);
    try {
      const { exportToWord } = await import('../services/wordExportService');
      await exportToWord(snapshot.content, snapshot.name, getExportPresetConfig(), snapshot.path, pendingImages);
    } catch (e) {
      // ISS-201 review MAJOR-3:导出失败(非 .docx 扩展名/磁盘满/权限)不再
      // 静默吞掉,与保存链同语义弹原生提示。
      console.error('Export failed:', e);
      await notifyIoError('export', e);
    }
  }, [activeTabId, notifyIoError, imageAssetStore]);

  const handleContentChange = useCallback((value: string, fromInput = false) => {
    // ISS-189：抑制窗口期内的 onChange（程序性 setValue 后的 input/markdownUpdated
    // 防抖回调）直接吞掉，不更新 content / dirty。窗口期外的「真正用户编辑」走原路径。
    if (activeTabIdRef.current !== activeTabId || (!fromInput && isSuppressed())) return;
    diagnosticLog.record('editor-input', { tabId: activeTabId });
    updateFile(activeTabId, (prev) => prev.content === value ? prev : ({
      ...prev,
      content: value,
      dirty: value !== prev.lastSavedContent,
    }));
    // extractMarkdownToc 会扫描全文，超长文档每键都跑会卡顿；防抖到输入停顿后刷新（ISS-159）。
    if (tocRefreshTimerRef.current !== null) {
      window.clearTimeout(tocRefreshTimerRef.current);
    }
    tocRefreshTimerRef.current = window.setTimeout(() => {
      tocRefreshTimerRef.current = null;
      setToc(extractMarkdownToc(value));
    }, TOC_REFRESH_DEBOUNCE_MS);
  }, [activeTabId, updateFile]);

  const handleUserInput = useCallback((value: string) => handleContentChange(value, true), [handleContentChange]);

  const handleNewDraft = useCallback(() => {
    flushInputRef.current?.();
    setContextMenu(null);
    newDraft();
  }, [newDraft]);

  const handleToggleEditorMode = useCallback(() => {
    flushInputRef.current?.();
    if (file.fileType === 'docx') return;
    setHtmlPresentationVisible(false);
    updateActiveTabMeta({ editorMode: editorMode === 'source' ? 'wysiwyg' : 'source' });
  }, [file.fileType, editorMode, updateActiveTabMeta]);

  const handleToggleWordPreview = useCallback(() => {
    if (file.fileType === 'docx') return;
    flushInputRef.current?.();
    setHtmlPresentationVisible(false);
    updateActiveTabMeta({ rightPanelMode: rightPanelMode === 'word' ? 'none' : 'word' });
  }, [file.fileType, rightPanelMode, updateActiveTabMeta]);

  const handleToggleWechatPreview = useCallback(() => {
    if (file.fileType === 'docx') return;
    flushInputRef.current?.();
    setHtmlPresentationVisible(false);
    updateActiveTabMeta({ rightPanelMode: rightPanelMode === 'wechat' ? 'none' : 'wechat' });
  }, [file.fileType, rightPanelMode, updateActiveTabMeta]);

  const handleRightPanelResizerPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const container = mainContentRef.current;
    if (!container) return;

    event.preventDefault();
    setResizingPanel('right');

    const updateWidth = (clientX: number) => {
      const rect = container.getBoundingClientRect();
      const tocOccupiedWidth = tocLayoutPinned
        ? tocLayoutWidth + PANEL_RESIZER_WIDTH
        : 0;
      const readableMaxWidth = rect.width
        - tocOccupiedWidth
        - mainPaneMinWidth
        - PANEL_RESIZER_WIDTH;
      const maxWidth = Math.max(
        RIGHT_PANEL_MIN_WIDTH,
        Math.min(RIGHT_PANEL_MAX_WIDTH, Math.round(rect.width * 0.62), readableMaxWidth),
      );
      const nextWidth = rect.right - clientX;
      setRightPanelWidth(Math.min(maxWidth, Math.max(RIGHT_PANEL_MIN_WIDTH, nextWidth)));
    };

    updateWidth(event.clientX);

    const handlePointerMove = (moveEvent: PointerEvent) => {
      updateWidth(moveEvent.clientX);
    };

    const handlePointerUp = () => {
      setResizingPanel(null);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
  }, [tocLayoutPinned, tocLayoutWidth, mainPaneMinWidth]);

  // 固定大纲左栏宽度拖拽：大纲贴 main-content 左缘，向右拖增宽。
  // 上下限与 .floating-toc.pinned 的 min-width/max-width 对齐（200px / 40%）。
  const handleTocResizerPointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>) => {
    const container = mainContentRef.current;
    if (!container) return;

    event.preventDefault();
    setResizingPanel('toc');

    const updateWidth = (clientX: number) => {
      const rect = container.getBoundingClientRect();
      const rightPanel = container.querySelector<HTMLElement>(
        ':scope > .word-preview-panel, :scope > .wechat-preview-panel',
      );
      const rightOccupiedWidth = rightPanelMode !== 'none'
        ? (rightPanel?.getBoundingClientRect().width ?? rightPanelWidth) + PANEL_RESIZER_WIDTH
        : 0;
      const readableMaxWidth = rect.width
        - rightOccupiedWidth
        - mainPaneMinWidth
        - PANEL_RESIZER_WIDTH;
      const maxWidth = Math.max(
        TOC_MIN_WIDTH,
        Math.min(TOC_MAX_WIDTH, Math.round(rect.width * 0.4), readableMaxWidth),
      );
      const nextWidth = clientX - rect.left;
      setTocWidth(Math.min(maxWidth, Math.max(TOC_MIN_WIDTH, nextWidth)));
    };

    updateWidth(event.clientX);

    const handlePointerMove = (moveEvent: PointerEvent) => {
      updateWidth(moveEvent.clientX);
    };

    const handlePointerUp = () => {
      setResizingPanel(null);
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
  }, [rightPanelMode, rightPanelWidth, mainPaneMinWidth]);

  // ISS-72：核心修复
  //   1. 必须传 onProgress，让 Tauri Channel 的 Started/Progress/Finished 事件进入状态机
  //   2. 加 5 分钟超时兜底，避免 Rust 端下载挂起时界面永久卡在"下载中"
  //   3. 错误信息走本地化映射
  const startBackgroundUpdateDownload = useCallback((source: UpdateSource, update: AvailableUpdate) => {
    if (updateDownloadVersionRef.current === update.version) return;

    // 防御性：取消上一次未结束的下载控制器（实际不会发生，但避免 race）
    downloadAbortRef.current?.abort();
    const abort = new AbortController();
    downloadAbortRef.current = abort;
    // ISS-99：本次尝试的令牌。新尝试(含重试)会 ++ 使旧令牌失效,
    // 旧尝试的 onProgress/then/catch 见到 attemptId 不再匹配即丢弃事件。
    const attemptId = ++updateAttemptRef.current;
    updateDownloadVersionRef.current = update.version;
    setUpdateState({ phase: 'downloading', source, update, percent: 0 });

    const timeoutPromise = new Promise<never>((_, reject) => {
      const timer = window.setTimeout(() => reject(new Error('download-timeout')), UPDATE_DOWNLOAD_TIMEOUT_MS);
      abort.signal.addEventListener('abort', () => window.clearTimeout(timer));
    });

    Promise.race([
      downloadAppUpdate(update.update, (p) => {
        if (abort.signal.aborted) return;
        if (updateAttemptRef.current !== attemptId) return;
        setUpdateState((current) => {
          if (updateAttemptRef.current !== attemptId) return current;
          if (current.phase !== 'downloading') return current;
          if (current.update.version !== update.version) return current;
          return { phase: 'downloading', source, update, percent: p.percent ?? current.percent ?? 0 };
        });
      }),
      timeoutPromise,
    ])
      .then(() => {
        if (abort.signal.aborted) return;
        if (updateAttemptRef.current !== attemptId) return;
        setUpdateState((current) => {
          if (updateAttemptRef.current !== attemptId) return current;
          if (current.phase !== 'downloading') return current;
          if (current.update.version !== update.version) return current;
          return { phase: 'ready', source, update };
        });
      })
      .catch((error) => {
        if (abort.signal.aborted) return;
        // ISS-99：旧尝试的迟到错误不得覆盖新尝试的状态；此 return 必须早于下面
        // updateDownloadVersionRef.current = null，否则会清掉当前有效尝试的去重守卫。
        if (updateAttemptRef.current !== attemptId) return;
        updateDownloadVersionRef.current = null;
        setUpdateState({
          phase: 'error',
          source,
          update,
          message: toUpdateErrorMessage(error, settings.locale, t),
        });
      })
      .finally(() => {
        if (downloadAbortRef.current === abort) downloadAbortRef.current = null;
      });
  }, [settings.locale, t]);

  const handleRestartUpdate = useCallback(async () => {
    if (updateState.phase !== 'ready') return;

    const readyUpdate = updateState.update;
    const source = updateState.source;
    setUpdateState({ phase: 'installing', source, update: readyUpdate });

    try {
      await installDownloadedAppUpdate(readyUpdate.update);
    } catch (error) {
      updateDownloadVersionRef.current = null;
      setUpdateState({
        phase: 'error',
        source,
        update: readyUpdate,
        message: toUpdateErrorMessage(error, settings.locale, t),
      });
    }
  }, [updateState, settings.locale, t]);

  // CodeMirror 在 macOS 把 Ctrl+N 绑定为下移光标。只在捕获阶段接管新建键，
  // 避免先移动光标或被内层编辑器消费，其余快捷键仍按原顺序处理。
  useEffect(() => {
    const onNew = (e: KeyboardEvent) => {
      if (!(e.metaKey || e.ctrlKey) || e.key.toLowerCase() !== 'n' || e.shiftKey || e.altKey) return;
      if (e.defaultPrevented || e.isComposing) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.repeat || settingsVisible || pendingClose || htmlTableViewer) return;
      handleNewDraft();
    };
    window.addEventListener('keydown', onNew, true);
    return () => window.removeEventListener('keydown', onNew, true);
  }, [handleNewDraft, settingsVisible, pendingClose, htmlTableViewer]);

  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      if (!mod) return;
      // Shift 或大写锁定可能让 KeyboardEvent.key 返回大写字母。
      const key = e.key.toLowerCase();
      if (key === 'o' && !e.shiftKey && !e.altKey) { e.preventDefault(); handleOpen(); return; }
      if (key === 's' && e.shiftKey && !e.altKey) { e.preventDefault(); handleSaveAs(); return; }
      if (key === 's' && !e.shiftKey && !e.altKey) { e.preventDefault(); handleSave(); return; }
      if (key === 'e' && e.shiftKey && !e.altKey) { e.preventDefault(); handleExportWord(); return; }
      if (key === 's' && e.altKey && !e.shiftKey) { e.preventDefault(); handleToggleEditorMode(); return; }
      if (key === 'p' && e.altKey && !e.shiftKey) { e.preventDefault(); handleToggleWordPreview(); return; }
      if (key === 'm' && e.altKey && !e.shiftKey) { e.preventDefault(); handleToggleWechatPreview(); return; }
      if (key === 'w' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        flushInputRef.current?.();
        void closeTab(activeTabId, { confirmDirty: confirmCloseDirty, onSave: saveDirtyTabById });
        return;
      }
      if (key === ',' && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        // ISS-180 闭合：SettingsPage 外壳已静态导入，可直接打开。同时
        // 预热 7 个非默认 section chunk，让后续切换 tab 零等待。
        setSettingsVisible(true);
        preloadNonDefaultSettingsSections();
      }
    };
    window.addEventListener('keydown', handler);
    return () => window.removeEventListener('keydown', handler);
  }, [handleOpen, handleSave, handleSaveAs, handleExportWord, handleToggleEditorMode, handleToggleWordPreview, handleToggleWechatPreview, closeTab, activeTabId, confirmCloseDirty, saveDirtyTabById]);

  useEffect(() => {
    const handler = async (e: DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      const items = e.dataTransfer?.files;
      if (!items || items.length === 0) return;
      const f = items[0];
      const path = (f as unknown as { path?: string }).path;
      if (path && isOpenableDocumentPath(path)) await handleOpenPath(path);
    };
    const prevent = (e: DragEvent) => { e.preventDefault(); e.stopPropagation(); };
    window.addEventListener('dragover', prevent);
    window.addEventListener('drop', handler);
    return () => {
      window.removeEventListener('dragover', prevent);
      window.removeEventListener('drop', handler);
    };
  }, [handleOpenPath]);

  useEffect(() => {
    if (!isTauriRuntime) return;

    let unlisten: (() => void) | undefined;
    let cancelled = false;

    void getCurrentWindow()
      .onDragDropEvent((event) => {
        if (event.payload.type !== 'drop') return;
        const path = firstOpenableDocumentPath(event.payload.paths);
        if (path) void handleOpenPath(path);
      })
      .then((fn) => {
        if (cancelled) {
          fn();
        } else {
          unlisten = fn;
        }
      })
      .catch((e) => console.warn('Failed to bind Tauri file drop:', e));

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [handleOpenPath, isTauriRuntime]);

  useEffect(() => {
    if (!isTauriRuntime) return;

    let unlisten: (() => void) | undefined;
    let cancelled = false;

    const openFirstSystemPath = (paths: unknown) => {
      if (!Array.isArray(paths)) return;
      const path = firstOpenableDocumentPath(paths.filter((candidate): candidate is string => (
        typeof candidate === 'string'
      )));
      if (!path) return;

      reopenAttempted.current = true;
      void handleOpenPath(path).catch((error) => {
        console.warn('Failed to open system file:', error);
      });
    };

    void listen<string[]>('opened-paths', (event) => {
      openFirstSystemPath(event.payload);
    }).then(async (listener) => {
      if (cancelled) {
        listener();
        return;
      }

      unlisten = listener;
      const pendingPaths = await invoke<string[]>('pending_opened_paths');
      if (!cancelled) {
        openFirstSystemPath(pendingPaths);
        setSystemOpenChecked(true);
      }
    }).catch((error) => {
      if (!cancelled) {
        console.warn('Failed to bind system file open:', error);
        setSystemOpenChecked(true);
      }
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [handleOpenPath, isTauriRuntime]);

  // Issue #68：拦截窗口关闭 / 应用退出。Rust 侧 CloseRequested → prevent_close +
  // emit `request:confirm-close`（见 lib.rs），前端收到后逐个确认 dirty 标签：
  // 任一「取消」则放弃关闭；全部「保存 / 不保存」处理后 invoke `confirm_close`
  // 真正销毁窗口。无 dirty 时直接关闭，不打扰用户。
  useEffect(() => {
    if (!isTauriRuntime) return;
    let cancelled = false;
    let unlisten: (() => void) | undefined;
    // ISS-200:防重入标志提升为 closingRef(跨 effect 重绑存活),见上方声明。

    void listen<{ label: string }>('request:confirm-close', async (event) => {
      // 只处理本窗口的关闭请求（多窗口场景下事件会广播，各窗口各管各的）。
      if (event.payload.label !== windowLabel) return;
      if (closingRef.current) return;
      closingRef.current = true;
      try {
        flushInputRef.current?.();
        const dirtyTabs = sessionTabsRef.current.filter((t) => t.file.dirty);
        const discarded = new Map<string, OpenedFile>();
        for (const tab of dirtyTabs) {
          const result = await confirmCloseDirty(tab.file.name);
          if (result === 'cancel') {
            closingRef.current = false;
            return; // 用户取消，保持窗口打开。
          }
          if (result === 'save' && !(await saveDirtyTabById(tab.id))) {
            closingRef.current = false;
            return;
          }
          if (result === 'discard') discarded.set(tab.id, tab.file);
        }
        flushInputRef.current?.();
        if (!prepareWindowClose(discarded)) {
          closingRef.current = false;
          return;
        }
        await invoke('confirm_close');
      } catch (error) {
        cancelWindowClose();
        console.warn('confirm-close flow failed:', error);
        closingRef.current = false;
      }
    }).then((listener) => {
      if (cancelled) {
        listener();
        return;
      }
      unlisten = listener;
    }).catch((error) => {
      console.warn('Failed to bind request:confirm-close:', error);
    });

    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [isTauriRuntime, windowLabel, confirmCloseDirty, saveDirtyTabById, prepareWindowClose, cancelWindowClose]);

  useEffect(() => {
    // 已恢复/主动打开过文档后，关闭最后一个标签不能再次触发旧单文件兜底。
    if (session.transferBackup || session.tabs.some((t) => t.file.path || t.file.content)) {
      reopenAttempted.current = true;
      return;
    }
    if (!systemOpenChecked || !restorePreviousSession || !settings.reopenLastFile || file.path || reopenAttempted.current) return;
    const lastPath = getLastOpenedPath();
    if (!lastPath) return;
    reopenAttempted.current = true;
    let idleId: number | undefined;
    const timeout = window.setTimeout(() => {
      const reopen = () => {
        void handleOpenPath(lastPath).catch((e) => {
          console.warn('Failed to reopen last file:', e);
        });
      };

      if ('requestIdleCallback' in window) {
        idleId = window.requestIdleCallback(reopen, { timeout: 1500 });
      } else {
        reopen();
      }
    }, 700);

    return () => {
      window.clearTimeout(timeout);
      if (idleId !== undefined && 'cancelIdleCallback' in window) {
        window.cancelIdleCallback(idleId);
      }
    };
  }, [file.path, handleOpenPath, restorePreviousSession, settings.reopenLastFile, systemOpenChecked, session.tabs, session.transferBackup]);

  useEffect(() => {
    // 防重入标志属于本次 effect 生命周期。用 state 会在请求刚发出时重跑
    // effect 并取消自己的异步结果/重试；开关变化本身已会触发 cleanup 和重建。
    if (!settings.autoUpdateCheck || !isTauriRuntime) return;
    let started = false;

    return scheduleDelayedAutoUpdateCheck({
      hasStarted: () => started,
      markStarted: () => { started = true; },
      checkForAppUpdate,
      // ISS-227：自动检查结果写入本地诊断日志（仅终态枚举，无原始错误文本），
      // 与手动检查路径的错误 UI 互补。
      onOutcome: (outcome) => diagnosticLog.record('update-check', { outcome }),
      onUpdateAvailable: (result) => startBackgroundUpdateDownload('auto', result),
    });
  }, [isTauriRuntime, settings.autoUpdateCheck, startBackgroundUpdateDownload]);

  // ISS-188：监听文件外部修改 → 自动 reload / 提示手动 reload。
  //
  // 数据流：Rust notify::recommended_watcher → src-tauri/src/lib.rs 发出
  // `watch:changed` 事件（带 atomic-replace 补偿 + last_event 去重）→
  // fileWatchService 转发到 onWatchChanged → 本 effect。
  //
  // 同一路径只监听、读盘一次。每个标签按自己的文件快照裁决，未保存的
  // 标签立即阻止写回，不能等 150ms 防抖或异步读取结束再处理。
  useEffect(() => {
    if (!isTauriRuntime || !settings.autoReloadExternalChanges) return;
    const timers = new Map<string, number>();
    const reading = new Set<string>();
    const queued = new Map<string, string[]>();
    let disposed = false;

    const matchingTabs = (path: string) => {
      if (sessionTabsRef.current.some((tab) => tab.id === activeTabIdRef.current && tab.file.path === path)) {
        flushInputRef.current?.();
      }
      return sessionTabsRef.current.filter((tab) => tab.file.path === path);
    };

    const reloadPath = async (path: string, ids: string[]) => {
      if (reading.has(path)) {
        queued.set(path, ids);
        return;
      }
      const targets = matchingTabs(path).filter((tab) => ids.includes(tab.id));
      guardTabs(targets.filter((tab) => tab.file.dirty));
      const clean = targets.filter((tab) => !tab.file.dirty && !hasExternalConflict(tab));
      if (!clean.length) return;
      const version = externalVersions.current.get(path);
      reading.add(path);
      try {
        const { openPath } = await import('../services/fileService');
        if (disposed) return;
        const opened = await openPath(path, settings.defaultEncoding);
        // 又有修改时跳过中间版本，交给最新一次防抖或补读。
        if (disposed || externalVersions.current.get(path) !== version) return;
        const latest = matchingTabs(path);
        const conflicts: Tab[] = [];
        for (const before of clean) {
          const tab = latest.find((item) => item.id === before.id);
          if (!tab || hasExternalConflict(tab)) continue;
          if (tab.file.dirty) {
            conflicts.push(tab);
          } else if (tab.file === before.file) {
            // ISS-218：云同步占位空读不能静默替换已有正文。
            if (isSuspiciousEmptyReload(opened, tab.file)) conflicts.push(tab);
            else replaceFileIfUnchanged(tab.id, tab.file, opened);
          }
        }
        guardTabs(conflicts);
      } catch (error) {
        // Keep the old text, but surface an explicit conflict when the current
        // encoding cannot represent the new disk bytes. A subsequent edit
        // must not silently save over those undecodable contents.
        if (error instanceof Error && error.name === 'InvalidDocumentEncodingError'
          && !disposed && externalVersions.current.get(path) === version) {
          guardTabs(matchingTabs(path).filter((tab) => ids.includes(tab.id)));
        }
        console.warn('[Folia] 自动重新加载失败:', error);
      } finally {
        reading.delete(path);
        const next = queued.get(path);
        queued.delete(path);
        if (next && !disposed && !timers.has(path)) void reloadPath(path, next);
      }
    };

    const off = onWatchChanged(({ path, kind }) => {
      // create/remove 交给用户决定。evicted 为云文件卸载，不触发下载。
      if (kind !== 'modify' || !path) return;
      const targets = matchingTabs(path);
      if (!targets.length) return;
      noteExternalChange(path);
      // 慢读或读盘失败时，原本干净的标签也可能在结果返回前变为未保存。
      // 先登记核对要求，成功重读会解除它。已知冲突不能因此降级。
      guardTabs(targets, 'verify');
      window.clearTimeout(timers.get(path));
      timers.delete(path);
      queued.delete(path);
      const ids = targets.filter((tab) => !tab.file.dirty && !hasExternalConflict(tab)).map((tab) => tab.id);
      if (!ids.length) return;
      timers.set(path, window.setTimeout(() => {
        timers.delete(path);
        void reloadPath(path, ids);
      }, 150));
    });
    return () => {
      disposed = true;
      off();
      for (const timer of timers.values()) window.clearTimeout(timer);
    };
  }, [isTauriRuntime, settings.autoReloadExternalChanges, settings.defaultEncoding, guardTabs, noteExternalChange, replaceFileIfUnchanged]);

  // #227：监听所有已打开标签，而不是只监听当前标签。后台标签被外部修改时
  // 立即按原 tabId 补读；关闭标签时释放对应 watcher。
  const watchedPathsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!isTauriRuntime) return;

    const paths = new Set(
      session.tabs
        .map((tab) => tab.file.path)
        .filter((path): path is string => Boolean(path)),
    );
    for (const path of Array.from(watchedPathsRef.current)) {
      if (!paths.has(path)) {
        externalVersions.current.delete(path);
        void unwatchFile(path);
        watchedPathsRef.current.delete(path);
      }
    }

    for (const path of paths) {
      if (watchedPathsRef.current.has(path)) continue;
      if (!externalVersions.current.has(path)) externalVersions.current.set(path, Symbol());
      watchedPathsRef.current.add(path);
      void watchFile(path).catch((error) => {
        watchedPathsRef.current.delete(path);
        console.warn('[Folia] watch_path 失败:', error);
      });
    }
  }, [isTauriRuntime, session.tabs]);

  useEffect(() => () => {
    for (const path of watchedPathsRef.current) {
      void unwatchFile(path);
    }
    watchedPathsRef.current.clear();
  }, []);

  const handleExternalChangeReload = useCallback(async () => {
    // 用户主动「放弃本地并重载」—— read 盘内容覆盖当前 tab 的 content，
    // dirty 重置为 false。后续 [source] effect → setValue 走抑制窗口。
    const targetTabId = activeTabId;
    const cur = session.tabs.find((t) => t.id === targetTabId);
    if (!cur || !cur.file.path) return;
    const version = externalVersions.current.get(cur.file.path);
    try {
      const { openPath } = await import('../services/fileService');
      const opened = await openPath(cur.file.path, settings.defaultEncoding);
      // MAJOR-2：await 期间用户切走了 tab → 丢弃，避免写错 tab。
      if (activeTabIdRef.current !== targetTabId || externalVersions.current.get(cur.file.path) !== version) return;
      flushInputRef.current?.();
      replaceFileIfUnchanged(targetTabId, cur.file, opened);
    } catch (error) {
      console.warn('[Folia] 外部修改重载失败:', error);
    }
  }, [activeTabId, session.tabs, settings.defaultEncoding, replaceFileIfUnchanged]);

  const handleExternalChangeDismiss = useCallback(() => {
    setExternalChange(activeTabId, file.path, 'dismissed');
  }, [activeTabId, file.path, setExternalChange]);

  const handleReloadTab = useCallback(async (tabId: string) => {
    const tab = session.tabs.find((item) => item.id === tabId);
    // 手动入口只对干净且路径有效的文件显示，避免静默丢弃未保存修改。
    if (!tab?.file.path || tab.file.dirty || tab.pathInvalid) return;
    const version = externalVersions.current.get(tab.file.path);
    // 读盘期间可能发生编辑；先要求自动保存核对磁盘，不能等待失败回执。
    guardTabs([tab], 'verify');
    try {
      const { openPath } = await import('../services/fileService');
      const opened = await openPath(tab.file.path, settings.defaultEncoding);
      if (externalVersions.current.get(tab.file.path) !== version) return;
      if (isSuspiciousEmptyReload(opened, tab.file)) {
        guardTabs([tab]);
        return;
      }
      replaceFileIfUnchanged(tabId, tab.file, opened);
    } catch (error) {
      if (error instanceof Error && error.name === 'InvalidDocumentEncodingError'
        && externalVersions.current.get(tab.file.path) === version) {
        const current = sessionTabsRef.current.find((item) => item.id === tabId && item.file.path === tab.file.path);
        // 编辑可改变 file 引用；保存或重新载入已改变基线时不能套用旧错误。
        if (current && (current.file === tab.file || (current.file.dirty
          && current.file.lastSavedContent === tab.file.lastSavedContent
          && current.file.diskBaseline === tab.file.diskBaseline))) guardTabs([current]);
      }
      console.warn('[Folia] 手动重新加载失败:', error);
      void notifyIoError('open', error);
    }
  }, [session.tabs, settings.defaultEncoding, replaceFileIfUnchanged, notifyIoError, guardTabs]);

  // 降级标签只在激活时读盘。失败后停止重试；空文件也是一次成功恢复。
  const { markPathInvalid } = session;
  const reloading = needsFileRead(activeTab) && !activeTab?.pathInvalid;
  useEffect(() => {
    if (!reloading) return;
    let cancelled = false;
    void import('../services/fileService')
      .then(async ({ openPath }) => {
        // 切换标签或开发模式重新挂载时，旧任务可能仍在等待模块。已取消就不再读盘。
        if (cancelled) return;
        const opened = await openPath(file.path, settings.defaultEncoding);
        if (!cancelled) replaceFileIfUnchanged(activeTabId, file, opened);
      })
      .catch(() => { if (!cancelled) markPathInvalid(activeTabId); });
    return () => { cancelled = true; };
  }, [reloading, activeTabId, file, settings.defaultEncoding, replaceFileIfUnchanged, markPathInvalid]);

  // ISS-221 / Issue #151:pathInvalid 期间持续抑制 autosave——重读失败(文件被删 /
  // 暂时性 IO 错误)后 reloading 因派生式含 !pathInvalid 而解除,但 content=''、
  // dirty=true 依旧成立,800ms tick 会 saveFile('') 把已删文件重建为空文件、或把
  // 盘上原文件覆盖为空。pathInvalid tab 的路径已不可信,静默写盘比不写更糟:
  // 用户内容由 session 草稿兜底,显式落盘走「另存为」(ISS-42)。
  const activePathInvalid = !!activeTab?.pathInvalid;

  // ISS-209 / Issue #149:重读窗口(reloading)内禁止 autosave——降级恢复 tab
  // 持久化时带 dirty=true 且 content='',若 800ms tick 在磁盘内容回填前触发,
  // saveFile(file) 会以空 content 覆盖磁盘文件。reloading 由 activeTab 派生,
  // 重读完成自然解除。本 effect 须位于 reloading 定义之后(const 无前向引用)。
  useEffect(() => {
    if (reloading || activePathInvalid) return;
    if (!settings.autoSave || !file.path || !file.dirty || file.fileType === 'docx') return;
    const currentTab = () => sessionTabsRef.current.find((tab) => tab.id === activeTabId);
    const blocked = () => hasExternalConflict(currentTab());
    if (blocked()) return;
    let cancelled = false;
    const timeout = window.setTimeout(() => {
      if (blocked()) return;
      const version = externalVersions.current.get(file.path);
      const isCurrent = () => !cancelled && !blocked() && currentTab()?.file === file
        && externalVersions.current.get(file.path) === version;
      void import('../services/fileService')
        .then(({ saveFile }) => saveFile(file, async (path, source) => {
          if (!isCurrent()) return null;
          // Every automatic write checks the actual saved bytes after entering
          // this path's write queue and before persisting new image assets.
          // Watcher delivery is not a guarantee (and auto-reload can be off).
          const matches = await matchesLatestDisk({ path, content: file.lastSavedContent, diskBaseline: file.diskBaseline });
          if (!isCurrent()) return null;
          if (!matches) {
            const tab = currentTab();
            if (tab) guardTabs([tab]);
            return null;
          }
          const content = await prepareContent(source, path);
          return isCurrent() ? content : null;
        }))
        .then(async (updated) => {
          // 切到另一标签只取消尚未开始的写入。已完成的 IO 仍交给原标签的快照比较。
          if (updated === file) return;
          if (externalVersions.current.get(file.path) !== version) {
            if (currentTab()?.file !== file || !await matchesLatestDisk(updated)) return;
          } else if (blocked()) return;
          if (activeTabIdRef.current === activeTabId) flushInputRef.current?.();
          applyWriteResult(activeTabId, file, updated);
        })
        .catch((e) => console.error('Auto-save failed:', e));
    }, 800);
    return () => {
      cancelled = true;
      window.clearTimeout(timeout);
    };
  }, [file, activeTabId, activeTab, settings.autoSave,
    applyWriteResult, reloading, activePathInvalid, prepareContent, guardTabs, matchesLatestDisk]);

  useEffect(() => {
    if (!isTauriRuntime) return;
    const title = file.dirty ? `* ${file.name}` : file.name;
    void getCurrentWindow()
      .setTitle(title)
      .catch((error) => console.warn('Failed to update window title:', error));
  }, [file.dirty, file.name, isTauriRuntime]);

  const isDocx = file.fileType === 'docx';
  // ISS-72：Toolbar 在 downloading / error 阶段也展示，让用户不开 settings 也能看到进度和错误。
  const updateToolbarStatus = (() => {
    switch (updateState.phase) {
      case 'downloading':
        return { phase: 'downloading' as const, version: updateState.update.version, percent: updateState.percent };
      case 'ready':
        return { phase: 'ready' as const, version: updateState.update.version };
      case 'installing':
        return { phase: 'installing' as const, version: updateState.update.version };
      case 'error':
        return {
          phase: 'error' as const,
          version: updateState.update?.version ?? '',
          message: updateState.message,
        };
      default:
        return undefined;
    }
  })();
  // ISS-72：AboutSection 需要真实 phase + 错误信息 + 重试入口。Toolbar 不需要这个派生。
  const updateSnapshot: {
    phase: 'idle' | 'downloading' | 'ready' | 'error';
    percent?: number;
    version?: string;
    message?: string;
  } = (() => {
    switch (updateState.phase) {
      case 'downloading':
        return { phase: 'downloading', percent: updateState.percent, version: updateState.update.version };
      case 'ready':
        return { phase: 'ready', version: updateState.update.version };
      case 'error':
        return { phase: 'error', version: updateState.update?.version, message: updateState.message };
      case 'installing':
        // 安装中归为 ready 视图——告诉用户已下载好、马上重启
        return { phase: 'ready', version: updateState.update.version };
      default:
        return { phase: 'idle' };
    }
  })();
  const handleRetryUpdate = useCallback(() => {
    if (updateState.phase !== 'error') return;
    if (!updateState.update) return;
    startBackgroundUpdateDownload(updateState.source, updateState.update);
  }, [updateState, startBackgroundUpdateDownload]);
  const shouldShowHtmlPresentation = htmlPresentationVisible && file.fileType === 'html' && !isDocx;
  const mainContentClassName = [
    'main-content',
    isDocx ? 'docx-layout' : 'writing-layout',
    tocLayoutPinned && !isDocx ? 'toc-pinned' : '',
    rightPanelMode !== 'none' && !isDocx ? 'right-panel-open' : '',
    rightPanelMode === 'word' && !isDocx ? 'word-preview-open' : '',
    rightPanelMode === 'wechat' && !isDocx ? 'wechat-preview-open' : '',
    shouldShowHtmlPresentation ? 'html-presentation-layout' : '',
    resizingPanel ? 'is-resizing' : '',
  ].filter(Boolean).join(' ');

  const resolveTocHeadings = useCallback((): HTMLElement[] => {
    const root = mainContentRef.current;
    return root ? bindRenderedTocHeadings(root, toc) : [];
  }, [toc]);

  const handleTocNavigate = useCallback((_item: TocItem, index: number) => {
    if (editorMode === 'source') {
      setSourceHeadingScrollRequest((current) => ({
        index,
        requestId: (current?.requestId ?? 0) + 1,
      }));
      setActiveTocIndex(index);
      return;
    }

    const target = resolveTocHeadings()[index];
    if (!target) return;
    scrollTocHeadingIntoView(target);
    setActiveTocIndex(index);
  }, [editorMode, resolveTocHeadings]);

  const handleTocPinnedChange = useCallback((nextPinned: boolean) => {
    setTocSessionPinned(nextPinned);
    if (!nextPinned && settings.tocAlwaysPinned) {
      updateSettings({ tocAlwaysPinned: false });
    }
  }, [settings.tocAlwaysPinned]);

  // ISS-220：「总是固定大纲」双入口（面板内按钮 + 设置页开关）读写同一 tocAlwaysPinned。
  // 面板内关闭时当前文档转为会话固定、视图不打扰（既有行为）；设置页关闭只解除偏好驱动
  // 的固定，手工固定（会话固定）不受影响——解除手工固定走面板「取消固定大纲」按钮。
  // 刻意不再监听 SETTINGS_CHANGED_EVENT 强制清除会话固定：同一开关两处入口若行为相反
  // （面板关=保留当前固定，设置关=连手工固定一起清）会让用户无法建立稳定预期。
  const handleTocAlwaysPinnedChange = useCallback((nextAlwaysPinned: boolean) => {
    if (!nextAlwaysPinned) {
      setTocSessionPinned(true);
    }
    updateSettings({ tocAlwaysPinned: nextAlwaysPinned });
  }, []);

  const handleHtmlTableView = useCallback((block: HtmlTableBlock) => {
    setHtmlTableViewer({ block });
  }, []);

  const handleCloseHtmlTableViewer = useCallback(() => {
    setHtmlTableViewer(null);
  }, []);

  useEffect(() => {
    if (toc.length === 0) return;
    if (editorMode === 'source') return;

    const updateActiveHeading = () => {
      // 最后一节短于一屏时，标题不一定能滚到定位线。到底后仍应激活最后一节。
      const scroller = root && findEditorScroller(root);
      if (scroller && scroller.scrollTop > 0 && scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop <= 1) {
        setActiveTocIndex(toc.length - 1);
        return;
      }
      const rootRect = root?.getBoundingClientRect();
      const anchorTop = (rootRect?.top ?? 0) + 96;
      const headings = resolveTocHeadings();
      let nextActive = 0;

      toc.forEach((_item, index) => {
        const heading = headings[index];
        if (!heading) return;
        if (heading.getBoundingClientRect().top <= anchorTop) {
          nextActive = index;
        }
      });

      setActiveTocIndex((current) => current === nextActive ? current : nextActive);
    };

    const root = mainContentRef.current;
    let frame: number | null = null;
    const scheduleUpdate = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        updateActiveHeading();
      });
    };
    const observer = new MutationObserver(scheduleUpdate);

    root?.addEventListener('scroll', scheduleUpdate, { capture: true, passive: true });
    window.addEventListener('resize', scheduleUpdate);
    if (root) {
      observer.observe(root, { childList: true, subtree: true });
    }
    scheduleUpdate();

    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      root?.removeEventListener('scroll', scheduleUpdate, true);
      window.removeEventListener('resize', scheduleUpdate);
      observer?.disconnect();
    };
    // 故意不含 file.content：内容变化通过上面的 MutationObserver 实时感知，
    // 不应每键都 disconnect + 重新 observe 整棵 DOM（ISS-159）。toc 变化时重建即可。
  }, [editorMode, resolveTocHeadings, toc, rightPanelMode]);

  const resourcePath = file.path || file.resourceBasePath || '';
  const editorPane = isDocx ? (
    <div className="editor-pane readonly-pane">
      <span>Word 文件为只读</span>
    </div>
  ) : editorMode === 'source' ? (
    <PaneBoundary
      key={`source:${activeTabId}`}
      className="editor-pane"
      message={t('sourcePaneFailed')}
      action={{ label: t('returnToVisualEditor'), run: handleToggleEditorMode }}
    >
      <EditorPane
        documentId={activeTabId}
        filePath={file.path}
        history={sourceHistory}
        source={file.content}
        autoFocusKey={activeTabId}
        onChange={handleUserInput}
        headingScrollRequest={sourceHeadingScrollRequest}
        onHistoryApiChange={setHistoryApi}
      />
    </PaneBoundary>
  ) : shouldShowHtmlPresentation ? (
    <PaneBoundary
      key={`html:${activeTabId}`}
      className="editor-pane"
      message={t('previewPaneFailed')}
      action={{ label: t('htmlPresentationBackLabel'), run: () => setHtmlPresentationVisible(false) }}
    >
      <HtmlPresentationPane
        source={file.content}
        filePath={resourcePath}
        onBack={() => setHtmlPresentationVisible(false)}
      />
    </PaneBoundary>
  ) : (
    <PaneBoundary
      key={`wysiwyg:${activeTabId}`}
      className="editor-pane"
      message={t('editorInitFailed')}
      action={{ label: t('switchToSource'), run: handleToggleEditorMode }}
    >
      <WysiwygEditorPane documentId={activeTabId} source={file.content} onChange={handleContentChange} onUserInput={handleUserInput} flushInputRef={flushInputRef} onViewComplexTable={handleHtmlTableView} filePath={resourcePath} onHistoryApiChange={setHistoryApi} />
    </PaneBoundary>
  );

  const closeRightPanel = () => updateActiveTabMeta({ rightPanelMode: 'none' });
  const rightPanel = rightPanelMode === 'word' && !isDocx ? (
    <WordPaperPreviewPane
      source={file.content}
      previewWidth={rightPanelLayoutWidth}
      canExport={Boolean(file.path)}
      onExportWord={handleExportWord}
      onClose={closeRightPanel}
      filePath={resourcePath}
    />
  ) : rightPanelMode === 'wechat' && !isDocx ? (
    <WechatPreviewPane
      source={file.content}
      fileName={file.name}
      onClose={closeRightPanel}
      filePath={resourcePath}
    />
  ) : null;

  const docxPane = (
    <div className="docx-preview-area">
      <PaneBoundary key={activeTabId} className="preview-shell" message={t('previewPaneFailed')}>
        <DocxPreviewPane html={file.docxHtml ?? ''} />
      </PaneBoundary>
    </div>
  );
  const appStyle = {
    fontSize: `${settings.zoomLevel}%`,
    '--reading-font-family': resolvePreviewFontFamily(settings),
    '--reading-heading-font-family': resolvePreviewHeadingFontFamily(settings),
    // ISS-191：主题 CSS 变量由 Wave 1 themePresets 提供，根部直接 spread。
    // 内置 6 套主题各自覆盖 26 个变量；自定义主题 variables=空，仅靠 elementCss 注入。
    ...themePreset.variables,
  } as CSSProperties;

  // ISS-85：右键菜单作用对象 = contextMenu.tabId 对应的 tab（可能不是当前激活 tab）。
  const contextMenuTab = contextMenu ? session.tabs.find((t) => t.id === contextMenu.tabId) : undefined;

  return (
    <ImageAssetStoreProvider store={imageAssetStore}>
    <div className="app-layout" style={appStyle}>
      {/* ISS-191：当前主题的 elementCss（古典元素规则 / 自定义导入 CSS）。
          React 会按 props.children 调换 textContent，无需 key 强制重建。 */}
      <style data-folia-theme>{themeStyleCss}</style>
      <Toolbar
        dirty={file.dirty}
        fileName={file.name}
        tabBar={
          <TabBar
            tabs={session.tabs}
            activeTabId={session.activeTabId}
            windowLabel={windowLabel}
            onSelect={(id) => { flushInputRef.current?.(); session.switchTab(id); }}
            onContextMenu={(id, x, y) => setContextMenu({ tabId: id, x, y })}
            onClose={(id) => {
              flushInputRef.current?.();
              void session.closeTab(id, { confirmDirty: confirmCloseDirty, onSave: saveDirtyTabById });
            }}
            onNew={() => { flushInputRef.current?.(); session.newBlankTab(); }}
            onTearOffViaDrag={isTearOffSupported ? tearOffViaDrag : undefined}
            onMergeBackDrop={isTearOffSupported ? handleMergeBackDrop : undefined}
          />
        }
        editorMode={editorMode}
        wordPreviewVisible={rightPanelMode === 'word'}
        wechatPreviewVisible={rightPanelMode === 'wechat'}
        editingDisabled={isDocx || needsFileRead(activeTab)}
        onToggleEditorMode={handleToggleEditorMode}
        onToggleWordPreview={handleToggleWordPreview}
        onToggleWechatPreview={handleToggleWechatPreview}
        onOpen={handleOpen}
        onSave={handleSave}
        onSaveAs={handleSaveAs}
        onOpenSettings={() => {
          // ISS-180 闭合：外壳已静态化，直接打开；预热 7 个非默认 section 并行抓 chunk。
          setSettingsVisible(true);
          preloadNonDefaultSettingsSections();
        }}
        onPreloadSettings={preloadNonDefaultSettingsSections}
        updateStatus={updateToolbarStatus}
        onRestartUpdate={handleRestartUpdate}
        historyAvailable={historyApi !== null}
        onUndo={() => historyApi?.undo()}
        onRedo={() => historyApi?.redo()}
        onRetryUpdate={handleRetryUpdate}
      />
      <div
        ref={mainContentRef}
        className={mainContentClassName}
        style={
          {
            '--right-panel-width': `${rightPanelLayoutWidth}px`,
            '--toc-width': `${tocWidth}px`,
            '--toc-layout-width': `${tocLayoutWidth}px`,
            '--main-min-width': `${mainPaneMinWidth}px`,
          } as React.CSSProperties
        }
      >
        {session.showHomePage ? (
          <RecentFilesPage
            recentFiles={session.recentFiles}
            onOpenFile={handleOpen}
            onOpenRecent={(path) => { void handleOpenPath(path); }}
            onNew={handleNewDraft}
            onRemoveRecent={(path) => session.removeRecentFile(path)}
            onClearRecent={() => session.clearRecentFiles()}
          />
        ) : reloading ? (
          <div className="editor-pane lazy-pane"><span>{t('reloadingLabel')}</span></div>
        ) : isDocx ? docxPane : (
          <>
            <FloatingToc
              items={toc}
              activeIndex={activeTocIndex}
              pinned={tocLayoutPinned}
              alwaysPinned={settings.tocAlwaysPinned}
              onPinnedChange={handleTocPinnedChange}
              onAlwaysPinnedChange={handleTocAlwaysPinnedChange}
              onNavigate={handleTocNavigate}
            />
            {tocLayoutPinned && (
              <div
                className={`toc-resizer ${resizingPanel === 'toc' ? 'dragging' : ''}`}
                role="separator"
                aria-label={t('tocResizeLabel')}
                aria-orientation="vertical"
                aria-valuemin={200}
                aria-valuemax={480}
                aria-valuenow={Math.round(tocLayoutWidth)}
                title={t('tocResizeTitle')}
                onPointerDown={handleTocResizerPointerDown}
                onDoubleClick={() => setTocWidth(260)}
              />
            )}
            {editorPane}
          </>
        )}
        {rightPanelMode !== 'none' && !isDocx && (
          <div
            className={`word-preview-resizer ${resizingPanel === 'right' ? 'dragging' : ''}`}
            role="separator"
            aria-label={t('rightPanelResizeLabel')}
            aria-orientation="vertical"
            aria-valuemin={360}
            aria-valuemax={760}
            aria-valuenow={Math.round(rightPanelLayoutWidth)}
            title={t('rightPanelResizeTitle')}
            onPointerDown={handleRightPanelResizerPointerDown}
            onDoubleClick={() => setRightPanelWidth(460)}
          />
        )}
        {rightPanel && (
          <PaneBoundary
            key={`${rightPanelMode}:${activeTabId}`}
            className={rightPanelMode === 'word' ? 'word-preview-panel' : 'wechat-preview-panel'}
            message={t('previewPaneFailed')}
            action={{ label: t('closePreviewLabel'), run: closeRightPanel }}
          >
            {rightPanel}
          </PaneBoundary>
        )}
      </div>
      <StatusBar
        key={activeTabId}
        filePath={file.path}
        dirty={file.dirty}
        draftPersisted={session.activeTab?.draftPersisted}
        pathInvalid={session.activeTab?.pathInvalid}
        sessionPersistFailedAt={session.persistFailedAt}
        transferBackupName={session.transferBackup?.file.name}
        onOpenTransferCopy={session.transferBackup ? handleOpenTransferCopy : undefined}
        reloading={reloading}
        externalChangeBlocked={activeTab?.autoSaveGuard === 'conflict'}
        onExternalChangeReload={handleExternalChangeReload}
        onExternalChangeDismiss={handleExternalChangeDismiss}
        onSaveAs={isDocx || needsFileRead(activeTab) ? undefined : handleSaveAs}
      />
      {contextMenu && (
        <ContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          onClose={() => setContextMenu(null)}
          onCloseTab={() => { void session.closeTab(contextMenu.tabId, { confirmDirty: confirmCloseDirty, onSave: saveDirtyTabById }); }}
          onCloseOthers={() => session.closeOthers(contextMenu.tabId)}
          onCloseToRight={() => session.closeToRight(contextMenu.tabId)}
          onCloseAll={() => session.closeAll()}
          isPlaceholder={contextMenuTab?.isPlaceholder ?? false}
          canRevealFile={!!contextMenuTab?.file.path && !contextMenuTab?.pathInvalid && isTauriRuntime}
          canReload={!!contextMenuTab?.file.path && !contextMenuTab?.file.dirty && !contextMenuTab?.pathInvalid && isTauriRuntime}
          onRevealInFileManager={() => {
            const path = contextMenuTab?.file.path;
            if (path) void revealPathInFileExplorer(path);
          }}
          onReload={() => { void handleReloadTab(contextMenu.tabId); }}
        />
      )}
      {settingsVisible && (
        // ISS-180 闭合：SettingsPage 外壳已静态导入，无需外层 <Suspense fallback>。
        // SettingsPage 内部仍保留 7 个非默认 section 的 <Suspense>，负责切换 tab
        // 时的"正在加载"过渡。
        <SettingsPage
          onClose={() => setSettingsVisible(false)}
          onUpdateAvailable={(update) => startBackgroundUpdateDownload('manual', update)}
          updateSnapshot={updateSnapshot}
          onRetryUpdate={handleRetryUpdate}
        />
      )}
      {htmlTableViewer && (
        <PaneBoundary
          overlayClassName="html-table-viewer-overlay"
          className="html-table-viewer-dialog"
          message={t('previewPaneFailed')}
          action={{ label: t('htmlTableViewerCloseLabel'), run: handleCloseHtmlTableViewer }}
        >
          <HtmlTableViewerOverlay
            block={htmlTableViewer.block}
            onClose={handleCloseHtmlTableViewer}
          />
        </PaneBoundary>
      )}
      {pendingClose && (
        <ConfirmCloseDialog
          fileName={pendingClose.fileName}
          onResolve={(result) => resolveClose(pendingClose, result)}
        />
      )}
    </div>
    </ImageAssetStoreProvider>
  );
}
