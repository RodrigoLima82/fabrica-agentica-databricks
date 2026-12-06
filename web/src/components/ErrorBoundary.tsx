import { Component, type ReactNode } from 'react';

export class ErrorBoundary extends Component<{ children: ReactNode; label?: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error('[fabrica] erro na interface:', error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="empty big">
        <p>Algo quebrou {this.props.label ? `em “${this.props.label}”` : 'nesta tela'}:</p>
        <pre className="feed-detail">{String(this.state.error.stack ?? this.state.error.message)}</pre>
        <button className="btn" onClick={() => this.setState({ error: null })}>
          Tentar de novo
        </button>
      </div>
    );
  }
}
