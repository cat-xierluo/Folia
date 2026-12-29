import { Component, type ReactNode } from 'react';
import { useSettings } from '../hooks/useSettings';
import { translate } from '../services/i18n';

interface PaneBoundaryProps {
  children: ReactNode;
  className: string;
  message: string;
  action?: { label: string; run: () => void };
  overlayClassName?: string;
}

function Failure({ className, message, action, overlayClassName, retry }: Omit<PaneBoundaryProps, 'children'> & { retry: () => void }) {
  const { locale } = useSettings();
  const modal = Boolean(overlayClassName);
  const panel = (
    <div
      className={`pane-error ${className}`}
      role={modal ? 'alertdialog' : 'alert'}
      aria-modal={modal || undefined}
      aria-label={modal ? message : undefined}
    >
      <p>{message}</p>
      <div className="pane-error-actions">
        <button type="button" className="primary-action-button" onClick={retry}>{translate(locale, 'retryLabel')}</button>
        {action && <button type="button" className="secondary-action-button" autoFocus={modal} onClick={action.run}>{action.label}</button>}
      </div>
    </div>
  );
  if (!modal) return panel;
  // 弹窗模块本身尚未加载，仍须保留关闭按钮、遮罩和键盘退出方式。
  return (
    <div
      className={overlayClassName}
      onClick={(e) => { if (e.target === e.currentTarget) action?.run(); }}
      onKeyDown={(e) => { if (e.key === 'Escape') { e.stopPropagation(); action?.run(); } }}
    >{panel}</div>
  );
}

// 只卸载出错的面板。由调用方按标签和面板类型设置 key，避免错误状态跟到别的文档。
export class PaneBoundary extends Component<PaneBoundaryProps> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  private retry = () => this.setState({ failed: false });

  render() {
    const { children, ...props } = this.props;
    return this.state.failed ? <Failure {...props} retry={this.retry} /> : children;
  }
}
