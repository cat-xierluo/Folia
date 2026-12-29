import { diagnosticLog } from '../services/diagnosticLog';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import CodeMirror from '@uiw/react-codemirror';
import { markdown } from '@codemirror/lang-markdown';
import { historyField, undo as cmUndo, redo as cmRedo } from '@codemirror/commands';
import { EditorState } from '@codemirror/state';
import { EditorView } from '@codemirror/view';
import { useSettings } from '../hooks/useSettings';
import { findMarkdownHeadingPosition } from '../services/tocService';
import type { EditorHistoryApi } from '../types/editor';

export type SourceHeadingScrollRequest = {
  index: number;
  requestId: number;
};

export type SourceHistory = Map<string, { path: string; content: string; json: unknown }>;
const historyFields = { history: historyField };

type EditorPaneProps = {
  source: string;
  documentId?: string;
  onChange: (value: string) => void;
  headingScrollRequest?: SourceHeadingScrollRequest;
  /** ISS-94 review B1：tab 标识，变化（切 tab）时允许重新触发 auto-focus。 */
  autoFocusKey?: string;
  /** ISS-228：view 就绪时上报撤销/重做 API，卸载时上报 null（与 WysiwygEditorPane 同形）。 */
  onHistoryApiChange?: (api: EditorHistoryApi | null) => void;
  history?: SourceHistory;
  filePath?: string;
};

export function EditorPane(props: EditorPaneProps) {
  const [localHistory] = useState<SourceHistory>(() => new Map());
  const { source, documentId, onChange } = props;
  const filePath = props.filePath ?? '';
  const history = props.history ?? localHistory;
  const [expected, setExpected] = useState({ source, filePath, generation: 0 });
  // 外部替换须重建 CM 状态，避免其自动把整篇替换加入旧撤销栈。
  if (expected.source !== source || expected.filePath !== filePath) {
    setExpected({ source, filePath, generation: expected.generation + 1 });
  }
  useLayoutEffect(() => {
    if (expected.generation && documentId) history.delete(documentId);
  }, [expected.generation, documentId, history]);
  const handleChange = useCallback((value: string) => {
    setExpected((previous) => ({ ...previous, source: value }));
    onChange(value);
  }, [onChange]);
  return (
    <SourceEditor key={expected.generation} {...props} history={history} filePath={filePath}
      restoreHistory={expected.generation === 0} onChange={handleChange} />
  );
}

function SourceEditor({ source, onChange, headingScrollRequest, autoFocusKey, documentId, onHistoryApiChange, history, filePath, restoreHistory }: EditorPaneProps & { history: SourceHistory; filePath: string; restoreHistory: boolean }) {
  const settings = useSettings();
  useEffect(() => { diagnosticLog.record('editor-source', { tabId: documentId, mode: 'source' }); }, [source, documentId]);
  const [editorView, setEditorView] = useState<EditorView | null>(null);
  const [initialState] = useState(() => {
    const saved = documentId ? history.get(documentId) : undefined;
    return restoreHistory && saved && saved.path === filePath && saved.content === source
      ? { json: saved.json, fields: historyFields }
      : undefined;
  });
  // 仅在离开该实例时取一次快照，不在每次按键时序列化整篇文档和历史。
  useLayoutEffect(() => {
    if (!documentId || !editorView) return;
    history.delete(documentId);
    return () => {
      const json = editorView.state.toJSON(historyFields);
      history.set(documentId, { path: filePath, content: json.doc, json });
    };
  }, [documentId, editorView, filePath, history]);
  const handledHeadingScrollRequestRef = useRef<number | null>(null);
  // ISS-94：新建空白文件时编辑器初始化完成后自动 focus 一次。
  // autoFocusKey 变化（切 tab）时重置标记，允许新空白文件再 focus。
  // autoFocusKey 区分「切 tab」与「清空文档」，避免编辑中途抢焦点。
  const focusedOnceRef = useRef(false);
  const prevAutoFocusKeyRef = useRef(autoFocusKey);
  const editorFontFamily = settings.editorFontFamily === 'System Default'
    ? 'var(--font-mono)'
    : `'${settings.editorFontFamily}', var(--font-mono)`;

  const extensions = useMemo(() => {
    const exts: Parameters<typeof CodeMirror>[0]['extensions'] = [markdown()];

    if (settings.editorTabSize !== 4) {
      exts.push(EditorState.tabSize.of(settings.editorTabSize));
    }

    if (settings.editorWordWrap) {
      exts.push(EditorView.lineWrapping);
    }

    exts.push(
      EditorView.theme({
        '&': {
          fontFamily: editorFontFamily,
        },
        '.cm-content': {
          fontSize: `${settings.editorFontSize}px`,
          fontFamily: editorFontFamily,
        },
        '.cm-gutters': {
          fontFamily: editorFontFamily,
        },
      })
    );

    return exts;
  }, [editorFontFamily, settings.editorFontSize, settings.editorTabSize, settings.editorWordWrap]);

  useEffect(() => {
    if (!editorView || !headingScrollRequest) return;
    if (handledHeadingScrollRequestRef.current === headingScrollRequest.requestId) return;

    const position = findMarkdownHeadingPosition(source, headingScrollRequest.index);
    if (position === null) return;

    handledHeadingScrollRequestRef.current = headingScrollRequest.requestId;
    editorView.dispatch({
      effects: EditorView.scrollIntoView(position, { y: 'start', yMargin: 24 }),
      selection: { anchor: position },
    });
  }, [editorView, headingScrollRequest, source]);

  // ISS-228：把 CM6 history 的 undo/redo 透出给外壳工具栏；view 卸载时置空。
  // onHistoryApiChange 由 AppLayout 传 useState setter（引用稳定），进 deps 安全。
  useEffect(() => {
    if (!editorView) return;
    onHistoryApiChange?.({ undo: () => cmUndo(editorView), redo: () => cmRedo(editorView) });
    return () => onHistoryApiChange?.(null);
  }, [editorView, onHistoryApiChange]);

  // ISS-94：editorView 就绪后，若 source 为空且未 focus 过，则 focus 一次。
  // autoFocusKey 变（切 tab）时重置 focusedOnceRef，让新空白文件能再次 auto-focus；
  // 清空已有文档（autoFocusKey 不变）不会重新 focus，避免编辑中途抢焦点。
  useEffect(() => {
    if (autoFocusKey !== prevAutoFocusKeyRef.current) {
      focusedOnceRef.current = false;
      prevAutoFocusKeyRef.current = autoFocusKey;
    }
    if (editorView && source.trim() === '' && !focusedOnceRef.current) {
      focusedOnceRef.current = true;
      try {
        editorView.focus();
      } catch (error) {
        // focus 失败不应阻塞编辑器正常工作，静默降级
        console.error('[Folia] EditorPane auto-focus 失败:', error);
      }
    }
  }, [editorView, source, autoFocusKey]);

  return (
    <div className="editor-pane">
      <CodeMirror
        value={source}
        initialState={initialState}
        height="100%"
        extensions={extensions}
        onChange={onChange}
        onCreateEditor={setEditorView}
        spellCheck={settings.editorSpellCheck}
        theme="light"
        basicSetup={{
          lineNumbers: settings.editorLineNumbers,
          searchKeymap: true,
          history: true,
        }}
      />
    </div>
  );
}
