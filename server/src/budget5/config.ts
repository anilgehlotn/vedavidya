// Budget ₹5: which models do which job, what they cost and the limits on every call. Change models here, not in code.
// Prices are USD per million tokens, from the providers' own pages (checked 23 December 2026):
//   https://platform.claude.com/docs/en/about-claude/pricing · https://docs.z.ai/guides/overview/pricing
export const MODE_ID = "budget_5", MODE_NAME = "Budget ₹5";

export type ProviderId = "claude" | "zai" | "gemini" | "qwen" | "kimi" | "minimax" | "deepseek";
export type Role = "grader" | "checker" | "judge";
export type Speed = "batch" | "instant";
interface Price { /** First day this price applies (UTC). */ from: string; speed: Speed; in: number; out: number; cachedIn: number;
  /** Requests with more input tokens than `over` are billed at these prices instead. */ long?: { over: number; in: number; out: number; cachedIn: number } }
export interface ModelSpec { provider: ProviderId; label: string; batch: boolean; imageInput: boolean; prices: Price[] }

export const MODELS: Record<string, ModelSpec> = {
  "claude-haiku-5-5": { provider: "claude", label: "Claude Haiku 5.5", batch: true, imageInput: true, prices: [
    { from: "2026-01-01", speed: "instant", in: 0.1, out: 0.5, cachedIn: 0.01, long: { over: 100_000, in: 0.5, out: 2.5, cachedIn: 0.05 } },
    { from: "2026-01-01", speed: "batch", in: 0.05, out: 0.25, cachedIn: 0.005, long: { over: 100_000, in: 0.25, out: 1.25, cachedIn: 0.025 } }] },
  "claude-sonnet-5-6": { provider: "claude", label: "Claude Sonnet 5.6", batch: true, imageInput: true, prices: [
    { from: "2026-01-01", speed: "instant", in: 2, out: 10, cachedIn: 0.1 }, { from: "2026-01-01", speed: "batch", in: 1, out: 5, cachedIn: 0.05 }] },
  "claude-opus-5-5": { provider: "claude", label: "Claude Opus 5.5", batch: false, imageInput: true, prices: [{ from: "2026-01-01", speed: "instant", in: 4, out: 20, cachedIn: 0.2 }] },
  // No batch API or batch price in Z.ai's docs, so it always runs at the normal price. Its thinking can't be switched off.
  "glm-5.3-flash": { provider: "zai", label: "GLM-5.3-Flash", batch: false, imageInput: true, prices: [
    { from: "2026-01-01", speed: "instant", in: 0.15, out: 0.5, cachedIn: 0.03 }] },
};

export interface ProviderSpec { id: ProviderId; label: string; baseUrl: string | null; state: "ready" | "locked" | "unconfirmed"; note: string }
/** Base URLs are fixed to the official ones: a key can never be sent anywhere else. */
export const PROVIDERS: ProviderSpec[] = [
  { id: "zai", label: "Z.ai (GLM)", baseUrl: "https://api.z.ai/api/paas/v4", state: "ready", note: "Second examiner. Needs a parent's permission for each student." },
  { id: "gemini", label: "Google Gemini", baseUrl: null, state: "locked", note: "Locked: needs Google's written approval" },
  ...([["qwen", "Alibaba (Qwen)"], ["kimi", "Moonshot (Kimi)"], ["minimax", "MiniMax"], ["deepseek", "DeepSeek"]] as const).map(([id, label]) =>
    ({ id, label, baseUrl: null, state: "unconfirmed" as const, note: "Off: image input, prices and under-18 rules not confirmed in official docs" })),
];

export interface Limits { effort: "low" | "medium" | "high"; /** Output limit, thinking included. */ maxOutput: number }
export interface Setup { grader: string; checker: string; /** null: disputed questions go straight to the teacher. */ judge: string | null }
/** Sonnet as main examiner was priced from the real bill (about Rs 13 a student), so Haiku is the main examiner. */
export const SETUP: Setup = { grader: "claude-haiku-5-5", checker: "glm-5.3-flash", judge: "claude-sonnet-5-6" };
/** Writes a paper's yes/no criteria, once per paper: a mistake there would cost every student in the class.
 *  The spare is used only if the key can't use the first one. */
export const CRITERIA = { model: "claude-opus-5-5", spare: "claude-sonnet-5-6", maxOutput: 32_000 };
export const LIMITS: Record<string, Partial<Record<Role, Limits>>> = {
  "claude-haiku-5-5": { grader: { effort: "medium", maxOutput: 36_000 } },
  "claude-sonnet-5-6": { judge: { effort: "low", maxOutput: 1_800 } },
  "glm-5.3-flash": { checker: { effort: "low", maxOutput: 24_000 } },
};
/** Instant: all disputed answers of a sheet share one third check, because separate full-price ones don't fit in ₹5.
 *  Each answer after the first may add this much to the reply. */
export const JUDGE_EXTRA_OUTPUT = 400;
/** When a full third check doesn't fit in what is left, its reply may be cut to this much, plus the second number per further answer. */
export const JUDGE_LEAST_OUTPUT = [900, 300] as const;
/** When there isn't even room for that, the main examiner looks again at the cut-out alone, for a few paise. That counts
 *  as a third opinion, not as the deciding one. Always at the normal price, so nothing has to be waited for. */
export const CLOSE_LOOK: Limits = { effort: "medium", maxOutput: 3_000 };
export const CAP_INR = 5, DEFAULT_USD_INR = 92.8;
/** "Instant" costs twice as much on Claude, so it thinks less and may write less. */
export const INSTANT_LIMITS: Limits = { effort: "low", maxOutput: 20_000 };
/** Pages are sent at this size. A Claude image costs one token per 28 × 28 pixels, so at most 56 × 56; GLM's docs give no number, so it is assumed higher. */
export const PAGE_EDGE = 1568, IMAGE_TOKENS: Record<string, number> = { claude: 3136, zai: 4500 };
