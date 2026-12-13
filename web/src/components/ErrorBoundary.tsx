import { Component } from 'react';
import type { ErrorInfo, ReactNode } from 'react';
import { AlertTriangle, RotateCcw, X } from 'lucide-react';
import { getStoredLang } from '../i18n.ts';

interface ErrorBoundaryProps {
  children: ReactNode;
  fallbackMode?: 'page' | 'drawer';
  resetKey?: string | number | null;
  onClose?: () => void;
}

interface ErrorBoundaryState {
  error: Error | null;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    // Keep error visible in browser DevTools for diagnosis
    console.error('[idid ErrorBoundary]', error, info.componentStack);
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null });
    }
  }

  private handleReset = () => {
    this.setState({ error: null });
  };

  render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;

    const mode = this.props.fallbackMode ?? 'page';
    const isEn = getStoredLang() === 'en';
    const bi = (zh: string, en: string) => (isEn ? en : zh);
    const message = error.message || bi('发生了未预期的渲染异常', 'An unexpected rendering error occurred');

    if (mode === 'drawer') {
      return (
        <>
          <div className="drawer-mask" onClick={this.props.onClose ?? this.handleReset} />
          <aside className="right-drawer-panel">
            <div
              className="hair-b"
              style={{
                padding: '16px 24px',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 12,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 14.5, fontWeight: 600 }}>
                <AlertTriangle size={15} strokeWidth={1.7} style={{ color: 'var(--c-rose)' }} />
                <span>{bi('对话详情加载异常', 'Session Failed to Render')}</span>
              </div>
              <button
                type="button"
                className="mac-icon-btn"
                onClick={this.props.onClose ?? this.handleReset}
                title={bi('关闭', 'Close')}
              >
                <X size={15} strokeWidth={1.6} />
              </button>
            </div>
            <div style={{ padding: 24, display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div style={{ fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.6 }}>
                {bi(
                  '渲染该条对话时遇到异常字段，已拦截以防影响主页面：',
                  'Encountered an unexpected field while rendering this session:',
                )}
              </div>
              <pre
                className="mono hair-all"
                style={{
                  margin: 0,
                  padding: '10px 12px',
                  borderRadius: 8,
                  background: 'var(--subtle)',
                  fontSize: 12,
                  color: 'var(--c-rose)',
                  whiteSpace: 'pre-wrap',
                  wordBreak: 'break-word',
                }}
              >
                {message}
              </pre>
              <div style={{ display: 'flex', gap: 8 }}>
                <button type="button" className="mac-btn" onClick={this.handleReset}>
                  <RotateCcw size={13} strokeWidth={1.6} />
                  <span>{bi('重试', 'Retry')}</span>
                </button>
                {this.props.onClose && (
                  <button type="button" className="mac-btn-primary" onClick={this.props.onClose}>
                    {bi('关闭面板', 'Close Drawer')}
                  </button>
                )}
              </div>
            </div>
          </aside>
        </>
      );
    }

    return (
      <div
        className="mac-light"
        style={{
          minHeight: '100vh',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 24,
          background: 'var(--canvas)',
          color: 'var(--ink)',
        }}
      >
        <div
          className="hair-all"
          style={{
            width: '100%',
            maxWidth: 440,
            borderRadius: 12,
            padding: 24,
            display: 'flex',
            flexDirection: 'column',
            gap: 14,
            background: 'var(--canvas)',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 16, fontWeight: 600 }}>
            <AlertTriangle size={17} strokeWidth={1.7} style={{ color: 'var(--c-rose)' }} />
            <span>{bi('页面遇到渲染异常', 'Something Went Wrong')}</span>
          </div>
          <div style={{ fontSize: 13.5, color: 'var(--ink-2)', lineHeight: 1.6 }}>
            {bi('已捕获异常避免白屏，可以尝试重试或返回首页。', 'Caught an error to prevent a blank page. Try again or return to Today.')}
          </div>
          <pre
            className="mono hair-all"
            style={{
              margin: 0,
              padding: '10px 12px',
              borderRadius: 8,
              background: 'var(--subtle)',
              fontSize: 12,
              color: 'var(--c-rose)',
              whiteSpace: 'pre-wrap',
              wordBreak: 'break-word',
            }}
          >
            {message}
          </pre>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="mac-btn" onClick={this.handleReset}>
              <RotateCcw size={13} strokeWidth={1.6} />
              <span>{bi('重试', 'Retry')}</span>
            </button>
            <button
              type="button"
              className="mac-btn-primary"
              onClick={() => {
                window.location.href = import.meta.env.VITE_STATIC_DEMO === '1' ? '#/today' : '/today';
              }}
            >
              {bi('返回首页', 'Back to Today')}
            </button>
          </div>
        </div>
      </div>
    );
  }
}
