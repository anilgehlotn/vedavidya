// The provider keys Budget ₹5 uses. Z.ai's is app-wide, set only by the platform owner. Claude's is the one the app already uses.
import { one, run } from "../db.js";
import { PLATFORM_KEY } from "../ai/claude.js";
import { decrypt, encrypt } from "../secrets.js";
import "./tables.js";
import { PROVIDERS, type ProviderId } from "./config.js";

interface KeyRow { key_enc: string; last4: string; enabled: number; tested_at: string | null; test_error: string | null }
const row = (p: ProviderId) => one<KeyRow>("SELECT * FROM b5_keys WHERE provider = ?", p);
/** For server code only: never put this in a response or a log. */
export function keyFor(p: ProviderId, orgId: string): string | null {
  if (p === "claude") return decrypt(one<{ k: string | null }>("SELECT claude_key_enc k FROM orgs WHERE id = ?", orgId)?.k) || PLATFORM_KEY || null;
  const r = row(p);
  return r?.enabled && PROVIDERS.find((x) => x.id === p)?.state === "ready" ? decrypt(r.key_enc) : null;
}
/** What the settings page may see. */
export function keyStatus(p: ProviderId) {
  const r = row(p);
  return { saved: Boolean(r), last4: r?.last4 ?? null, enabled: Boolean(r?.enabled), readable: r ? Boolean(decrypt(r.key_enc)) : false, tested_at: r?.tested_at ?? null, test_error: r?.test_error ?? null };
}
export function saveKey(p: ProviderId, key: string, userId: string) {
  if (PROVIDERS.find((x) => x.id === p)?.state !== "ready") throw new Error(`${p} can't be used yet`);
  run(`INSERT INTO b5_keys (provider, key_enc, last4, saved_by) VALUES (?,?,?,?) ON CONFLICT(provider) DO UPDATE SET key_enc = excluded.key_enc, last4 = excluded.last4,
    saved_by = excluded.saved_by, saved_at = CURRENT_TIMESTAMP, tested_at = NULL, test_error = NULL`, p, encrypt(key), key.slice(-4), userId);
}
/** Which key is missing, in words for the screen; null when Budget ₹5 can run. */
export function missingKey(orgId: string): string | null {
  const no = [!keyFor("claude", orgId) && "Claude", !keyFor("zai", orgId) && "Z.ai (GLM)"].filter(Boolean);
  return no.length ? `Budget ₹5 needs the ${no.join(" and ")} key` : null;
}
