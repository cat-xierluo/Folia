import { useEffect, useMemo, useRef, useState } from 'react';
import { useSettings } from '../hooks/useSettings';
import { translate } from '../services/i18n';
import {
  buildHtmlPresentationSrcDoc,
  createHtmlPresentationDocumentWithLocalResources,
  postHtmlPresentationCommand,
  type HtmlPresentationCommand,
} from '../services/htmlPresentationService';

type HtmlPresentationPaneProps = {
  source: string;
  filePath?: string;
  onBack: () => void;
};

const EMPTY_PRESENTATION_DOCUMENT = '<!doctype html><html><head></head><body></body></html>';

function focusPresentationFrame(iframe: HTMLIFrameElement) {
  iframe.focus();
  if (!navigator.userAgent.includes('jsdom')) {
    iframe.contentWindow?.focus();
  }
}

export function HtmlPresentationPane({ source, filePath, onBack }: HtmlPresentationPaneProps) {
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const paneRef = useRef<HTMLDivElement>(null);
  const settings = useSettings();
  const t = (key: Parameters<typeof translate>[1]) => translate(settings.locale, key);
  const [refreshToken, setRefreshToken] = useState(0);
  const [mediaWarning, setMediaWarning] = useState<{ key: string; warning: string } | null>(null);
  const srcDoc = useMemo(
    () => buildHtmlPresentationSrcDoc(source, filePath),
    // refreshToken 是刻意的刷新信号：即便 source/filePath 不变，刷新时也要重建 srcDoc。
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [filePath, source, refreshToken],
  );
  const shouldInlineLocalResources = !filePath || '__TAURI_INTERNALS__' in window;
  const srcDocKey = `${filePath ?? ''}\u0000${source}\u0000${refreshToken}`;
  const [inlinedSrcDoc, setInlinedSrcDoc] = useState<{ key: string; doc: string } | null>(null);
  const effectiveSrcDoc = shouldInlineLocalResources
    ? (inlinedSrcDoc?.key === srcDocKey ? inlinedSrcDoc.doc : EMPTY_PRESENTATION_DOCUMENT)
    : srcDoc;

  useEffect(() => {
    if (!shouldInlineLocalResources) return;

    let cancelled = false;
    // ISS-201：资源读取走受控 Rust 命令（媒体扩展名白名单 + denied-root 黑
    // 名单 + canonicalize 防逃逸），不再依赖 fs 插件宽泛 allow-*。
    const reader = filePath ? import('@tauri-apps/api/core')
      .then(({ invoke }) => async (path: string, mediaOnly?: boolean) => {
        const args = mediaOnly ? { path, mediaOnly: true } : { path };
        const data = await invoke<ArrayBuffer | Uint8Array | number[]>('read_presentation_resource', args);
        if (data instanceof Uint8Array) return data;
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        return new Uint8Array(data);
      }) : Promise.resolve(async () => { throw new Error('missing document path'); });
    void reader.then((readFile) => createHtmlPresentationDocumentWithLocalResources(source, {
        filePath,
        readFile,
        onMediaFailure: (reason) => {
          if (!cancelled) setMediaWarning((previous) => ({ key: srcDocKey, warning: reason === 'oversize' || (previous?.key === srcDocKey && previous.warning.includes('20 MiB'))
            ? '部分本地媒体无法加载或迁移，可能超过 20 MiB；请检查文件大小、位置、格式和访问权限。'
            : '部分本地媒体无法加载或迁移；请检查文件位置、格式和访问权限。' }));
        },
      }))
      .then((doc) => {
        if (!cancelled) setInlinedSrcDoc({ key: srcDocKey, doc });
      })
      .catch((error) => {
        console.warn('Failed to inline HTML presentation resources:', error);
      });

    return () => {
      cancelled = true;
    };
  }, [filePath, shouldInlineLocalResources, source, srcDocKey]);

  useEffect(() => {
    const iframe = iframeRef.current;
    if (!iframe) return;

    const focusFrame = () => {
      focusPresentationFrame(iframe);
    };

    const timeout = window.setTimeout(focusFrame, 0);
    iframe.addEventListener('load', focusFrame);

    return () => {
      window.clearTimeout(timeout);
      iframe.removeEventListener('load', focusFrame);
    };
  }, [effectiveSrcDoc]);

  const handleCommand = (command: HtmlPresentationCommand) => {
    postHtmlPresentationCommand(iframeRef.current, command);
    if (iframeRef.current) {
      focusPresentationFrame(iframeRef.current);
    }
  };

  const handleRefresh = () => {
    // 重置内联缓存，使本地资源路径重新走 createHtmlPresentationDocumentWithLocalResources；
    // refreshToken 变化会触发 srcDoc 重新构建、srcDocKey 失配回填空文档占位、iframe key 变化重新挂载。
    setInlinedSrcDoc(null);
    setRefreshToken((value) => value + 1);
  };

  const handleFullscreen = async () => {
    const iframe = iframeRef.current;
    // Fullscreen API 定义在 Element 上，不在 Window 上：contentWindow 无此方法，
    // 故直接对 iframe 元素调用。全屏 iframe 本体（仅幻灯片区域，工具栏在 iframe 外不进入）。
    if (iframe) {
      try {
        await iframe.requestFullscreen();
        return;
      } catch {
        // iframe 进入全屏失败则回退到父容器
      }
    }
    const pane = paneRef.current;
    if (pane?.requestFullscreen) {
      try {
        await pane.requestFullscreen();
      } catch (error) {
        console.warn('Failed to enter fullscreen for HTML presentation:', error);
      }
    }
  };

  return (
    <div className="html-presentation-pane" aria-label={t('htmlPresentationAria')} ref={paneRef}>
      <div className="html-presentation-toolbar">
        <div className="html-presentation-heading">
          <span>{t('htmlPresentationTitle')}</span>
          <small>{t('htmlPresentationDesc')}</small>
        </div>
        <div className="html-presentation-actions">
          <button
            type="button"
            className="settings-action-button"
            aria-label={t('htmlPresentationPreviousLabel')}
            onClick={() => handleCommand('previous')}
          >
            {t('htmlPresentationPreviousLabel')}
          </button>
          <button
            type="button"
            className="settings-action-button"
            aria-label={t('htmlPresentationNextLabel')}
            onClick={() => handleCommand('next')}
          >
            {t('htmlPresentationNextLabel')}
          </button>
          <button
            type="button"
            className="settings-action-button"
            aria-label={t('htmlPresentationRefreshLabel')}
            onClick={handleRefresh}
          >
            {t('htmlPresentationRefreshLabel')}
          </button>
          <button
            type="button"
            className="settings-action-button"
            aria-label={t('htmlPresentationFullscreenLabel')}
            onClick={handleFullscreen}
          >
            {t('htmlPresentationFullscreenLabel')}
          </button>
          <button
            type="button"
            className="settings-action-button"
            aria-label={t('htmlPresentationBackLabel')}
            onClick={onBack}
          >
            {t('htmlPresentationBackLabel')}
          </button>
        </div>
      </div>
      {mediaWarning?.key === srcDocKey && <div role="status">{mediaWarning.warning}</div>}
      <iframe
        key={`html-presentation-frame-${refreshToken}`}
        ref={iframeRef}
        className="html-presentation-frame"
        title={t('htmlPresentationFrameTitle')}
        sandbox="allow-scripts allow-forms allow-modals allow-pointer-lock allow-popups allow-presentation"
        allow="fullscreen"
        srcDoc={effectiveSrcDoc}
      />
    </div>
  );
}
