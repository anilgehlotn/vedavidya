// The ₹5 limit. Before a call is sent, its worst case is reserved; if that could pass the limit, the call isn't made.
// Afterwards the reservation is replaced by the real cost. If the server dies mid-call the reservation stays, so
// money that may have been spent is always counted, and the same call is never sent again.
import { all, one, run } from "../db.js";
import "./tables.js";
import { CAP_INR, DEFAULT_USD_INR, MODELS, type Speed } from "./config.js";

export interface Usage { input: number; output: number; /** Part of `output`. */ thinking: number; /** Part of `input`. */ cached: number }

export function priceOn(model: string, speed: Speed, date = new Date()) {
  const day = date.toISOString().slice(0, 10);
  const p = MODELS[model]?.prices.filter((x) => x.speed === speed && x.from <= day).sort((a, b) => b.from.localeCompare(a.from))[0];
  if (!p) throw new Error(`No ${speed} price for ${model} on ${day}`);
  return p;
}
export function usd(model: string, speed: Speed, u: Usage, date = new Date()) {
  const base = priceOn(model, speed, date), p = base.long && u.input > base.long.over ? base.long : base;
  return ((u.input - u.cached) * p.in + u.cached * p.cachedIn + u.output * p.out) / 1e6;
}
export function usdInr() {
  const v = Number(one<{ value: string }>("SELECT value FROM platform_settings WHERE key = 'budget5_usd_inr'")?.value);
  return Number.isFinite(v) && v > 0 ? v : DEFAULT_USD_INR;
}
/** The most a call can cost: all input at full price and every allowed output token used. */
export const worstCaseInr = (model: string, speed: Speed, maxInput: number, maxOutput: number, rate = usdInr(), date = new Date()) =>
  usd(model, speed, { input: maxInput, output: maxOutput, thinking: 0, cached: 0 }, date) * rate;

/** Spent so far in this marking, counting unfinished calls at their worst case. */
export const committedInr = (runId: string) =>
  one<{ t: number | null }>("SELECT sum(coalesce(cost_inr, reserved_inr)) t FROM b5_calls WHERE run_id = ?", runId)?.t ?? 0;

/** The longest reply that still fits in what is left of the ₹5, for a request of this size. */
export function outputThatFits(runId: string, model: string, speed: Speed, maxInput: number) {
  const room = CAP_INR - committedInr(runId) - worstCaseInr(model, speed, maxInput, 0);
  return Math.max(0, Math.floor(room / worstCaseInr(model, speed, 0, 1) - 0.01));
}

export interface CallPlan { orgId: string; attemptId: string; runId: string; key: string; model: string; speed: Speed; maxInput: number; maxOutput: number }
export type Reservation = { ok: true; id: number } | { ok: false; why: "over_limit" | "already_made" };
/** Holds the worst-case cost of a call. Synchronous, so two calls can't both take the last of the money. */
export function reserve(c: CallPlan): Reservation {
  if (one("SELECT 1 FROM b5_calls WHERE run_id = ? AND call_key = ?", c.runId, c.key)) return { ok: false, why: "already_made" };
  const rate = usdInr(), worst = worstCaseInr(c.model, c.speed, c.maxInput, c.maxOutput, rate);
  if (!(committedInr(c.runId) + worst <= CAP_INR)) return { ok: false, why: "over_limit" };
  run("INSERT INTO b5_calls (org_id, attempt_id, run_id, call_key, model, speed, reserved_inr, usd_inr) VALUES (?,?,?,?,?,?,?,?)",
    c.orgId, c.attemptId, c.runId, c.key, c.model, c.speed, worst, rate);
  return { ok: true, id: one<{ id: number }>("SELECT id FROM b5_calls WHERE run_id = ? AND call_key = ?", c.runId, c.key)!.id };
}
export const markSent = (id: number, batchId: string | null = null) => run("UPDATE b5_calls SET state = 'sent', batch_id = ? WHERE id = ?", batchId, id);
/** Records what the call really used. `error` when the answer was billed but couldn't be used. */
export function settle(id: number, u: Usage, error: string | null = null) {
  const c = one<{ model: string; speed: Speed; usd_inr: number; created_at: string }>("SELECT model, speed, usd_inr, created_at FROM b5_calls WHERE id = ?", id)!;
  const cost = usd(c.model, c.speed, u, new Date(c.created_at.replace(" ", "T") + "Z")) * c.usd_inr;
  run("UPDATE b5_calls SET state = ?, cost_inr = ?, input_tokens = ?, output_tokens = ?, thinking_tokens = ?, cached_tokens = ?, error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ? AND cost_inr IS NULL",
    error ? "failed" : "done", cost, u.input, u.output, u.thinking, u.cached, error, id);
  return cost;
}
/** The call may have run but its real cost can't be known (broken connection, crash): count its worst case. */
export const lose = (id: number, error: string | null) =>
  run("UPDATE b5_calls SET state = ?, cost_inr = reserved_inr, error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ? AND cost_inr IS NULL", error ? "failed" : "done", error, id);
/** The provider was too busy to take the call: nothing ran, so the same call may be made again later. */
export const forget = (id: number) => run("DELETE FROM b5_calls WHERE id = ? AND cost_inr IS NULL", id);
/** The provider refused the call or never ran it, so it cost nothing. Only for failures known not to be billed. */
export const release = (id: number, error: string) =>
  run("UPDATE b5_calls SET state = 'failed', cost_inr = 0, error = ?, finished_at = CURRENT_TIMESTAMP WHERE id = ? AND cost_inr IS NULL", error, id);
export const callsOf = (runId: string) => all<Record<string, any>>("SELECT * FROM b5_calls WHERE run_id = ? ORDER BY id", runId);
