import { Component, useEffect, useRef, type ReactNode } from 'react';
import { useSettings } from '../hooks/useSettings';
import { translate } from '../services/i18n';
import { PaneReloadRequired } from './paneReload';

interface PaneBoundaryProps {
  children: ReactNode;
  className: string;
  message: string;
  action?: { label: string; run: () => void };
  overlayClassName?: string;
}

interface FailureProps extends Omit<PaneBoundaryProps, 'children'> {
  retry: () => void;
  reload: boolean;
}

function Failure({ className, message, action, overlayClassName, reload, retry }: FailureProps) {
  const { locale } = useSettings();
  const overlayRef = useRef<HTMLDivElement>(null);
  const firstButtonRef = useRef<HTMLButtonElement>(null);
  const close = useRef(action?.run);
  const modal = Boolean(overlayClassName);
  useEffect(() => { close.current = action?.run; }, [action]);

  useEffect(() => {
    if (!modal) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      event.stopPropagation();
      close.current?.();
    };
    const onFocus = (event: FocusEvent) => {
      if (overlayRef.current && event.target instanceof Node && !overlayRef.current.contains(event.target)) {
        firstButtonRef.current?.focus();
      }
    };
    // 焦点被程序移到遮罩外时，Esc 仍须生效，并把焦点收回弹窗。
    window.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('focusin', onFocus);
    return () => {
      window.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('focusin', onFocus);
    };
  }, [modal]);

  const trapTabKey = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab') return;
    const items = Array.from(overlayRef.current?.querySelectorAll<HTMLButtonElement>('button') ?? []);
    if (items.length === 0) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const panel = (
    <div
      className={`pane-error ${className}`}
      role={modal ? 'alertdialog' : 'alert'}
      aria-modal={modal || undefined}
      aria-label={modal ? message : undefined}
    >
      <p>{message}</p>
      <div className="pane-error-actions">
        <button ref={firstButtonRef} type="button" className="primary-action-button" onClick={retry}>{translate(locale, 'retryLabel')}</button>
        {action && <button type="button" className="secondary-action-button" autoFocus={modal} onClick={action.run}>{action.label}</button>}
        {reload && <button type="button" className="secondary-action-button" onClick={() => window.location.reload()}>{translate(locale, 'reloadWindowLabel')}</button>}
      </div>
    </div>
  );
  if (!modal) return panel;
  // 弹窗模块本身尚未加载，仍须保留关闭按钮、遮罩和键盘退出方式。
  return (
    <div
      ref={overlayRef}
      className={overlayClassName}
      onKeyDown={trapTabKey}
      onClick={(e) => { if (e.target === e.currentTarget) action?.run(); }}
    >{panel}</div>
  );
}

// 只卸载出错的面板。由调用方按标签和面板类型设置 key，避免错误状态跟到别的文档。
export class PaneBoundary extends Component<PaneBoundaryProps> {
  state = { failed: false, reload: false };

  static getDerivedStateFromError(error: unknown) {
    return { failed: true, reload: error instanceof PaneReloadRequired };
  }

  private retry = () => this.setState({ failed: false, reload: false });

  render() {
    const { children, ...props } = this.props;
    return this.state.failed ? <Failure {...props} reload={this.state.reload} retry={this.retry} /> : children;
  }
}
