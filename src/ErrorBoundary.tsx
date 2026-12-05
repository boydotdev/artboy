import { Component, type ErrorInfo, type ReactNode } from 'react';
import { reportClientError } from './errors';

interface Props {
  children: ReactNode;
}
interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    reportClientError({
      where: 'react',
      message: error.message,
      stack: error.stack,
      componentStack: info.componentStack ?? undefined,
    });
  }

  render() {
    if (this.state.error) {
      return (
        <div className="crash">
          <div className="crash-card">
            <h2>Something broke</h2>
            <p>The error was logged. Your imported scans are safe — they're saved in this browser.</p>
            <pre>{this.state.error.message}</pre>
            <div className="crash-actions">
              <button className="primary" onClick={() => location.reload()}>
                Reload
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
