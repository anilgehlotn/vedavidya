// Talks to Claude (batch and instant) and Z.ai. Every failure says whether money may have been spent:
//   unbilled – the provider refused the request, so it never ran
//   unknown  – the connection broke or the server failed: it may have run, so its worst case stays counted
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import sharp from "sharp";
import type { z } from "zod";
import { AppError } from "../lib/errors.js";
import { jobContext } from "../lib/jobs.js";
import { LIMITS, PROVIDERS } from "./config.js";
import type { Usage } from "./money.js";
import { Reply, RULES, SHAPE, sheetPrompt, type RunQuestion } from "./prompts.js";
import { parseReads } from "./rules.js";

export interface Ask { model: string; effort: "low" | "medium" | "high"; maxOutput: number; images: { label: string; jpeg: Buffer; /** The most it can cost, when that is known. */ tokens?: number }[]; text: string }
export type Answer = { ok: true; text: string; /** null: the provider didn't say what it used, so the worst case is counted. */ usage: Usage | null } | { ok: false; error: string; usage: Usage | null };
export class ProviderError extends AppError {
  constructor(code: string, message: string, public billed: "unbilled" | "unknown", opts: { busy?: boolean; stop?: boolean; cause?: unknown } = {}) {
    super(code, message, { retryable: !opts.stop, busy: opts.busy, cause: opts.cause, status: 502 }); this.stop = Boolean(opts.stop);
  }
  /** Trying again can't help until someone fixes it (key rejected, no credit). */
  stop: boolean;
}
const NAME = { claude: "Claude", zai: "Z.ai (GLM)" } as const;
/** The provider's own words could repeat parts of a request or key, so only our wording is shown. */
function fromStatus(who: keyof typeof NAME, status: number, about: string, cause?: unknown): ProviderError {
  const n = NAME[who], money = /credit balance|insufficient balance|recharge|1113/i.test(about);
  if (money) return new ProviderError("AI_NO_CREDIT", `The ${n} account has no money left. Add credit there, then mark again.`, "unbilled", { stop: true, cause });
  if (status === 401 || status === 403) return new ProviderError("AI_KEY_REJECTED", `The ${n} key was rejected. The app owner should check it.`, "unbilled", { stop: true, cause });
  if (status === 429 || status === 529 || status === 503) return new ProviderError("AI_BUSY", `${n} is busy right now.`, "unbilled", { busy: true, cause });
  if (status >= 400 && status < 500) return new ProviderError("AI_REQUEST_INVALID", `${n} didn't accept the request (error ${status}).`, "unbilled", { stop: true, cause });
  return new ProviderError("AI_ERROR", `${n} had a problem (error ${status}).`, "unknown", { cause });
}
function claudeError(e: unknown) {
  if (e instanceof ProviderError) return e;
  if (e instanceof Anthropic.APIError && e.status) return fromStatus("claude", e.status, e.message, e);
  return new ProviderError("AI_NETWORK", "The connection to Claude broke.", "unknown", { cause: e });
}

// No automatic repeats when sending: a repeated send could be paid for twice.
const claude = (key: string, maxRetries: number) => new Anthropic({ apiKey: key, maxRetries, timeout: 10 * 60_000 });
// The format without the SDK's own reading of the reply: that reports a cut-off answer as a broken connection, and its real cost is lost.
const format = (z: z.ZodType) => { const { type, schema } = zodOutputFormat(z); return { type, schema }; };
const claudeParams = (a: Ask) => ({
  model: a.model, max_tokens: a.maxOutput, system: RULES,
  output_config: { effort: a.effort, format: format(Reply) as any },
  messages: [{ role: "user" as const, content: [...a.images.flatMap((i) => [{ type: "text" as const, text: `${i.label}:` },
    { type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: i.jpeg.toString("base64") } }]), { type: "text" as const, text: a.text }] }],
});
function claudeAnswer(m: any): Answer {
  const u = m.usage ?? {}, cached = u.cache_read_input_tokens ?? 0;
  const usage: Usage = { input: (u.input_tokens ?? 0) + cached + (u.cache_creation_input_tokens ?? 0), output: u.output_tokens ?? 0, thinking: u.output_tokens_details?.thinking_tokens ?? 0, cached };
  if (m.stop_reason === "max_tokens") return { ok: false, error: "Claude's answer was cut off", usage };
  if (m.stop_reason !== "end_turn") return { ok: false, error: `Claude stopped early (${m.stop_reason})`, usage };
  return { ok: true, text: m.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join(""), usage };
}

export async function claudeInstant(key: string, a: Ask): Promise<Answer> {
  try { return claudeAnswer(await claude(key, 0).messages.stream(claudeParams(a) as any, { signal: jobContext()?.signal }).finalMessage()); }
  catch (e) { throw claudeError(e); }
}
/** Sends requests as one half-price batch. Returns the batch id, by which the answers are fetched later. */
export async function claudeBatch(key: string, asks: { id: string; ask: Ask }[]): Promise<string> {
  try { return (await claude(key, 0).messages.batches.create({ requests: asks.map((x) => ({ custom_id: x.id, params: claudeParams(x.ask) as any })) }, { signal: jobContext()?.signal })).id; }
  catch (e) { throw claudeError(e); }
}
/** The answers of a finished batch, or null while it is still running. Asking is free, so this may be repeated. */
export async function claudeBatchResults(key: string, batchId: string): Promise<Map<string, Answer> | null> {
  try {
    const c = claude(key, 3), b = await c.messages.batches.retrieve(batchId);
    if (b.processing_status !== "ended") return null;
    const out = new Map<string, Answer>(), none: Usage = { input: 0, output: 0, thinking: 0, cached: 0 };
    for await (const r of await c.messages.batches.results(batchId))
      out.set(r.custom_id, r.result.type === "succeeded" ? claudeAnswer(r.result.message)
        : { ok: false, usage: none, error: r.result.type === "expired" ? "Claude didn't get to it within 24 hours" : r.result.type === "canceled" ? "The request was cancelled at Claude" : "Claude couldn't process the request" }); // these are never billed
    return out;
  } catch (e) { throw claudeError(e); }
}

/** One structured answer from Claude at the normal price (used once per paper, not per student). */
export async function claudeJson<T>(key: string, o: { model: string; maxOutput: number; system: string; text: string; format: z.ZodType<T> }): Promise<{ data: T | null; usage: Usage }> {
  let m: any;
  try { m = await claude(key, 0).messages.stream({ model: o.model, max_tokens: o.maxOutput, system: o.system, output_config: { effort: "medium", format: format(o.format) as any }, messages: [{ role: "user", content: o.text }] } as any, { signal: jobContext()?.signal }).finalMessage(); }
  catch (e) { throw claudeError(e); }
  const a = claudeAnswer(m); let raw: unknown = null;
  if (a.ok) try { raw = JSON.parse(a.text); } catch { /* handled below */ }
  const p = o.format.safeParse(raw);
  return { data: p.success ? p.data : null, usage: a.usage! };
}

const zaiUrl = () => (process.env.ZAI_BASE_URL ?? PROVIDERS.find((p) => p.id === "zai")!.baseUrl!) + "/chat/completions"; // the variable is for tests
async function zaiPost(key: string, body: unknown, ms: number) {
  const stop = AbortSignal.timeout(ms), job = jobContext()?.signal;
  let r: Response, text: string;
  try { r = await fetch(zaiUrl(), { method: "POST", redirect: "error", headers: { "content-type": "application/json", authorization: `Bearer ${key}` }, body: JSON.stringify(body), signal: job ? AbortSignal.any([stop, job]) : stop }); text = await r.text(); }
  catch (e) { throw new ProviderError("AI_NETWORK", stop.aborted ? "Z.ai (GLM) took too long to answer." : "The connection to Z.ai (GLM) broke.", "unknown", { cause: e }); }
  if (!r.ok) throw fromStatus("zai", r.status, text.slice(0, 500));
  try { return JSON.parse(text); } catch (e) { throw new ProviderError("AI_ERROR", "Z.ai (GLM) sent an unreadable reply.", "unknown", { cause: e }); }
}
export async function zaiInstant(key: string, a: Ask, ms = 8 * 60_000): Promise<Answer> {
  const d = await zaiPost(key, {
    model: a.model, max_tokens: a.maxOutput, stream: false, temperature: 0.1, thinking: { type: "enabled" }, reasoning_effort: a.effort, response_format: { type: "json_object" },
    messages: [{ role: "system", content: `${RULES}\n${SHAPE}` }, { role: "user", content: [...a.images.flatMap((i) => [{ type: "text", text: `${i.label}:` },
      { type: "image_url", image_url: { url: `data:image/jpeg;base64,${i.jpeg.toString("base64")}` } }]), { type: "text", text: a.text }] }],
  }, ms);
  const c = d?.choices?.[0], u = d?.usage;
  const usage: Usage | null = Number.isFinite(u?.prompt_tokens) && Number.isFinite(u?.completion_tokens) ? { input: u.prompt_tokens, output: u.completion_tokens,
    thinking: u.completion_tokens_details?.reasoning_tokens ?? 0, cached: u.prompt_tokens_details?.cached_tokens ?? 0 } : null;
  if (c?.finish_reason !== "stop") return { ok: false, error: c?.finish_reason === "length" ? "GLM's answer was cut off" : c?.finish_reason === "sensitive" ? "GLM declined the page" : "GLM stopped early", usage };
  return { ok: true, text: String(c.message?.content ?? ""), usage };
}
const SAMPLE: RunQuestion = { id: "q1", type: "short", text: "A wave has frequency 170 Hz and wavelength 2 m. Find its speed.", options: [], correct_option: null, numeric_answer: 340, unit: "m/s", marks: 1, negative_marks: 0, diagram: false, solution: "v = f × λ = 340 m/s", criteria: [{ id: "a", text: "Finds 340 m/s", marks: 1 }] };
/** "Test connection": marks a made-up one-line page with exactly the settings used for real sheets, so passing means marking works.
 *  Costs a few paise. No student's work is used. */
export async function zaiTest(key: string, model: string): Promise<string | null> {
  try {
    const jpeg = await sharp(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><rect width="800" height="400" fill="white"/><text x="60" y="180" font-size="44">v = 170 x 2 = 340 m/s</text></svg>')).jpeg().toBuffer();
    const a = await zaiInstant(key, { model, ...LIMITS[model].checker!, images: [{ label: "Page 1", jpeg }], text: sheetPrompt("Physics", [SAMPLE], null) }, 90_000);
    if (!a.ok) return `${a.error} during the test.`;
    const p = parseReads(a.text, [SAMPLE], 1);
    return p.ok ? null : `GLM answered, but not in the form marking needs (${p.error}). Test again; if it keeps failing, don't use it for real sheets.`;
  } catch (e) { return e instanceof ProviderError ? e.message : "The test failed"; }
}
