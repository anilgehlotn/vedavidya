// When a screen crashes, show a calm message with an error ID (instead of a blank page), report the crash to the
// server's error log, and let the person reload. Navigating to another page clears it (the boundary is keyed by path).
import React from "react";
import { reportError } from "../lib/errorReport";

interface State { error: Error | null; errorId: string | null }
export class ErrorBoundary extends React.Component<{ children: React.ReactNode; compact?: boolean }, State> {
  state: State = { error: null, errorId: null };
  static getDerivedStateFromError(error: Error): Partial<State> { return { error }; }
  componentDidCatch(error: Error, info: React.ErrorInfo) {
    void reportError(error, { kind: "react", component: info.componentStack ?? undefined }).then((errorId) => this.setState({ errorId }));
  }
  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div role="alert" className="card card-pad stack" style={{ maxWidth: 560, margin: this.props.compact ? "24px 0" : "64px auto", textAlign: "left" }}>
        <b style={{ fontSize: 18 }}>Something went wrong on this page</b>
        <p className="muted" style={{ margin: 0 }}>Your work that was already saved is safe. Reloading the page usually fixes this.
          If it keeps happening, send the reference below to the Veda Vidya team.</p>
        <div className="small muted">Reference: <b style={{ color: "var(--ink)" }}>{this.state.errorId ?? "(not sent: check your connection)"}</b></div>
        <div className="row" style={{ gap: 8 }}>
          <button className="btn btn-primary" onClick={() => location.reload()}>Reload the page</button>
          <a className="btn btn-ghost" href="/app">Go to the dashboard</a>
        </div>
      </div>
    );
  }
}
