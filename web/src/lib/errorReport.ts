// Sends browser crashes to the server's error log (Platform page), so a problem on a teacher's or parent's phone
// can be found and fixed. At most 5 reports per page load; duplicates are skipped; reporting never throws.
import { ApiError, getToken } from "./api";

let sent = 0;
const seen = new Set<string>();

/** Reports an error and returns its error ID (or null if it couldn't be sent). */
export async function reportError(err: unknown, extra: { kind?: string; component?: string } = {}): Promise<string | null> {
  try {
    const e = err instanceof Error ? err : new Error(String((err as { message?: unknown })?.message ?? err));
    const key = `${e.message}|${(e.stack ?? "").split("\n")[1] ?? ""}`;
    if (seen.has(key) || sent >= 5) return null;
    seen.add(key); sent++;
    const token = getToken();
    const r = await fetch("/api/client-errors", {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify({ message: e.message.slice(0, 1000) || "Unknown error", stack: e.stack?.slice(0, 6000), url: location.pathname, kind: extra.kind, component: extra.component?.slice(0, 3000) }),
    });
    return r.ok ? ((await r.json()) as { error_id?: string }).error_id ?? null : null;
  } catch { return null; }
}

/** Catches errors nobody handled (outside React's error screen). */
export function installGlobalErrorReporting() {
  window.addEventListener("error", (ev) => {
    // Script/resource load failures carry no error object; skip them (usually ad blockers or a flaky connection).
    if (ev.error) void reportError(ev.error, { kind: "window.error" });
  });
  window.addEventListener("unhandledrejection", (ev) => {
    // API errors are already shown to the user and recorded on the server; network drops aren't bugs.
    if (ev.reason instanceof ApiError) return;
    void reportError(ev.reason, { kind: "unhandledrejection" });
  });
}
