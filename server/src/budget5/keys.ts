// The provider keys Budget ₹5 uses. Z.ai's: the institute's own (its admin saves it in Settings), else the app-wide one the
// platform owner may set and share. Claude's is the one the app already uses.
import { one, run } from "../db.js";
import { PLATFORM_KEY } from "../ai/claude.js";
import { decrypt, encrypt } from "../secrets.js";
import "./tables.js";
import { PROVIDERS, type ProviderId } from "./config.js";

interface KeyRow { key_enc: string; last4: string; enabled: number; tested_at: string | null; test_error: string | null }
const row = (p: ProviderId) => one<KeyRow>("SELECT * FROM b5_keys WHERE provider = ?", p);
/** own: every institute, each with its own Z.ai key (the default) · on: every institute, and those without a key use the
 *  owner's · test: only the app owner · off: nobody. */
export type Availability = "off" | "test" | "own" | "on";
export const availability = (): Availability => { const v = one<{ value: string }>("SELECT value FROM platform_settings WHERE key = 'budget5_enabled'")?.value; return v === "off" || v === "test" || v === "on" ? v : "own"; };
interface OrgKey { key_enc: string; last4: string; tested_at: string | null; test_error: string | null }
const orgRow = (orgId: string) => one<OrgKey>("SELECT * FROM b5_org_keys WHERE org_id = ?", orgId);
export const orgKey = (orgId: string) => decrypt(orgRow(orgId)?.key_enc ?? null);
export function orgKeyStatus(orgId: string) {
  const r = orgRow(orgId);
  return { saved: Boolean(r && decrypt(r.key_enc)), last4: r?.last4 ?? null, tested_at: r?.tested_at ?? null, test_error: r?.test_error ?? null };
}
export const saveOrgKey = (orgId: string, key: string, userId: string) => run(`INSERT INTO b5_org_keys (org_id, key_enc, last4, saved_by) VALUES (?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET
  key_enc = excluded.key_enc, last4 = excluded.last4, saved_by = excluded.saved_by, saved_at = CURRENT_TIMESTAMP, tested_at = NULL, test_error = NULL`, orgId, encrypt(key), key.slice(-4), userId);
export const orgKeyTested = (orgId: string, problem: string | null) => run("UPDATE b5_org_keys SET tested_at = CURRENT_TIMESTAMP, test_error = ? WHERE org_id = ?", problem, orgId);
export const removeOrgKey = (orgId: string) => run("DELETE FROM b5_org_keys WHERE org_id = ?", orgId);
/** For server code only: never put this in a response or a log. */
export function keyFor(p: ProviderId, orgId: string): string | null {
  if (p === "claude") return decrypt(one<{ k: string | null }>("SELECT claude_key_enc k FROM orgs WHERE id = ?", orgId)?.k) || PLATFORM_KEY || null;
  const own = p === "zai" ? orgKey(orgId) : null; if (own) return own;
  return ["on", "test"].includes(availability()) ? sharedKey(p) : null; // the owner's key is only used by others once the owner says so
}
/** The app owner's key for this provider. */
export function sharedKey(p: ProviderId): string | null {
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
