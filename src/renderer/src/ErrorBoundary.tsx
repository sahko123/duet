import { Component, type ReactNode } from "react";

/** A rendering error shows what broke and a way back, instead of a blank window. */
export class ErrorBoundary extends Component<{ children: ReactNode }, { error?: Error }> {
  state: { error?: Error } = {};

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: { componentStack?: string | null }) {
    console.error("[renderer] crashed:", error, info.componentStack);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="crash">
        <h2>Something went wrong in this window</h2>
        <p className="muted">Your chats keep running in the background. Reloading the window brings them back.</p>
        <pre>{error.message}</pre>
        <button className="primary" onClick={() => location.reload()}>Reload window</button>
      </div>
    );
  }
}
