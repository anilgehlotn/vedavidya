// All Claude API calls live here: question-paper generation and answer-sheet evaluation.
// Each institute uses its own API key, saved (encrypted) from Settings → AI engine.
import Anthropic from "@anthropic-ai/sdk";
import { zodOutputFormat } from "@anthropic-ai/sdk/helpers/zod";
import path from "node:path";
import sharp from "sharp";
import { one, run } from "../db.js";
import { storage } from "../lib/storage.js";
import { decrypt } from "../secrets.js";
import { AppError } from "../lib/errors.js";
import { jobContext } from "../lib/jobs.js";
import { GeneratedPaper, SheetEvaluation, SheetRecheck, type SheetRecheck as SheetRecheckResult, PracticePlan, ReteachBrief, SubtopicTags, Question, PageIdentification, type Section } from "./schemas.js";

// ---- Which model does which job ----
// "mixed" (default): Sonnet reads question papers and writes answer keys (once per paper), Haiku marks each answer
// sheet, and Sonnet re-checks doubtful answers within a cost cap per student (see markingCapUsd). "budget" skips the
// second check: unsure answers are flagged for the teacher instead. Institutes can also pick one model for everything in Settings → AI engine.
export const MODELS = {
  opus: process.env.CLAUDE_MODEL_STRONG ?? "claude-opus-5-5",
  sonnet: process.env.CLAUDE_MODEL_MID ?? "claude-sonnet-5-6",
  haiku: process.env.CLAUDE_MODEL_FAST ?? "claude-haiku-5-5",
};
export type AiTask = "paper" | "marking" | "recheck" | "tagging" | "practice" | "brief" | "identify";
export const AI_MODE_IDS = ["mixed", "budget", "sonnet", "opus"] as const;
export type AiMode = (typeof AI_MODE_IDS)[number];
export const AI_MODES: Record<AiMode, Record<AiTask, string | null>> = {
  mixed: { paper: MODELS.sonnet, marking: MODELS.haiku, recheck: MODELS.sonnet, tagging: MODELS.haiku, practice: MODELS.sonnet, brief: MODELS.sonnet, identify: MODELS.haiku },
  budget: { paper: MODELS.sonnet, marking: MODELS.haiku, recheck: null, tagging: MODELS.haiku, practice: MODELS.sonnet, brief: MODELS.sonnet, identify: MODELS.haiku },
  sonnet: { paper: MODELS.sonnet, marking: MODELS.sonnet, recheck: null, tagging: MODELS.sonnet, practice: MODELS.sonnet, brief: MODELS.sonnet, identify: MODELS.sonnet },
  opus: { paper: MODELS.opus, marking: MODELS.opus, recheck: null, tagging: MODELS.opus, practice: MODELS.opus, brief: MODELS.opus, identify: MODELS.sonnet },
};
/** USD per million tokens (input, output, cache read, cache write), used for the cost estimate in Settings. */
export const PRICES: Record<string, { in: number; out: number; cacheRead: number; cacheWrite: number }> = {
  "claude-opus-5-5": { in: 4, out: 20, cacheRead: 0.2, cacheWrite: 5 },
  "claude-sonnet-5-6": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-sonnet-5-5": { in: 2, out: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  "claude-haiku-5-5": { in: 0.1, out: 0.5, cacheRead: 0.01, cacheWrite: 0.125 },
};
export const aiModeOf = (orgId: string): AiMode => {
  const m = one<{ ai_mode: string | null }>("SELECT ai_mode FROM orgs WHERE id = ?", orgId)?.ai_mode;
  return AI_MODE_IDS.find((x) => x === m) ?? "mixed";
};
/** "Let Sonnet decide doubtful answers" is on: where Sonnet marked an answer again, its mark is final and the teacher isn't asked. */
export const sonnetIsFinal = (orgId: string) => ["mixed", "budget"].includes(aiModeOf(orgId)) && one<{ v: number | null }>("SELECT settle_doubts v FROM orgs WHERE id = ?", orgId)?.v === 1;
/** The same in Budget mode, which has no second check otherwise: only the answers Haiku is unsure of go to Sonnet. */
export const settlesDoubts = (orgId: string) => aiModeOf(orgId) === "budget" && sonnetIsFinal(orgId);
/** A page to send, or just the part of it between top and bottom (fractions of its height). */
export interface PagePart { n: number; file: string; top?: number; bottom?: number }
const costUsd = (model: string, u: any) => {
  const p = PRICES[model] ?? PRICES[MODELS.sonnet] ?? PRICES["claude-sonnet-5-6"];
  return ((u?.input_tokens ?? 0) * p.in + (u?.output_tokens ?? 0) * p.out + (u?.cache_read_input_tokens ?? 0) * p.cacheRead + (u?.cache_creation_input_tokens ?? 0) * p.cacheWrite) / 1e6;
};

// ---- Cost cap per student (mixed mode) ----
// Marking one student's sheet may cost at most MARK_COST_CAP_INR for up to 4 pages (longer sheets in proportion).
// Haiku's marking comes first and costs little; the Sonnet second check only gets what is left.
export const INR_PER_USD = Number(process.env.INR_PER_USD ?? 95); // a little above the market rate, to stay on the safe side
const MARK_CAP_INR = Number(process.env.MARK_COST_CAP_INR ?? 10), CAP_PAGES = 4;
export const markingCapUsd = (pages: number) => (MARK_CAP_INR / INR_PER_USD) * Math.max(1, pages / CAP_PAGES);
/** What each marking job has spent so far, earlier tries included. */
const jobSpend = new Map<string, number>();
export const spentUsd = () => jobSpend.get(jobContext()?.job.id ?? "") ?? 0;
function addSpend(usd: number) {
  const id = jobContext()?.job.id;
  if (!id) return;
  if (jobSpend.size > 5000) jobSpend.delete(jobSpend.keys().next().value!);
  jobSpend.set(id, (jobSpend.get(id) ?? 0) + usd);
}
// Second check: pages are sent at 1568 px (sharp enough for handwriting; at most 56 × 56 image tokens each).
const RECHECK_EDGE = 1568, PAGE_TOKENS = 3136, PDF_TOKENS = 30_000;
/** The most output tokens a second check may use within `budgetUsd`, after paying for its input. */
export function recheckTokens(budgetUsd: number, pages: Omit<PagePart, "n">[], keyChars: number) {
  const p = PRICES[MODELS.sonnet] ?? PRICES["claude-sonnet-5-6"];
  const input = pages.reduce((t, x) => t + (/\.pdf$/i.test(x.file) ? PDF_TOKENS : Math.ceil(PAGE_TOKENS * ((x.bottom ?? 1) - (x.top ?? 0))) + (x.top === undefined ? 0 : 60)), 0) + Math.ceil(keyChars / 2.5) + 2500; // + instructions and answer format
  return Math.floor((budgetUsd - (input * p.in) / 1e6) / (p.out / 1e6));
}
/** The most output tokens each of `parts` more markings may use, so that together they stay within what is left of the sheet's cap. */
export function markingTokens(orgId: string, pages: number, parts: number) {
  const p = PRICES[modelFor(orgId, "marking") ?? MODELS.haiku] ?? PRICES[MODELS.sonnet], left = markingCapUsd(pages) - spentUsd(), input = ((Math.ceil(pages / parts) + 1) * PAGE_TOKENS + 15_000) * p.in / 1e6;
  return Math.min(64_000, Math.floor((left / parts - input) / (p.out / 1e6)));
}
/** The model for a job, or null when the job is switched off in this mode (re-checks outside "mixed"). */
export const modelFor = (orgId: string, task: AiTask) => AI_MODES[aiModeOf(orgId)][task];
// Server-side refusal fallback is available on these models (not on Haiku).
const HAS_FALLBACK = new Set(["claude-opus-5-5", "claude-sonnet-5-6", "claude-sonnet-5-5"]);
const MAX_REQUEST_BYTES = 30 * 1024 * 1024; // API request limit is 32 MB

/** A user-facing AI problem. `retryable` says whether trying again later could help (busy/overloaded vs. a bad key);
 *  `busy` marks Claude's rate limit or overload, which the job queue waits out without using up the sheet's tries. */
export class AiError extends AppError {
  // In a request: "AI is off" is the user's to fix (400); Claude busy is 503; any other Claude failure is 502 (upstream).
  constructor(message: string, retryable = false, busy = false, code = "AI_ERROR", cause?: unknown) {
    super(code, message, { retryable, busy, cause, status: code === "AI_OFF" || code === "NO_PAGES" || code === "FILE_PROBLEM" ? 400 : busy ? 503 : 502 });
  }
}
const retryableError = (e: unknown) =>
  e instanceof Anthropic.RateLimitError || e instanceof Anthropic.InternalServerError || e instanceof Anthropic.APIConnectionError ||
  (e instanceof Anthropic.APIError && (e.status === 529 || e.status === 408 || e.status === 409));

const clients = new Map<string, { client: Anthropic; gate: Gate }>();
const makeClient = (apiKey: string, gate: Gate) =>
  // The SDK retries 408/409/429/5xx and connection errors with backoff and honours retry-after. Every answer
  // (retries included) also tells the key's gate whether Claude is busy, so it can send fewer requests at once.
  new Anthropic({ apiKey, maxRetries: 6, timeout: 15 * 60 * 1000,
    fetch: async (url: any, init?: any) => {
      const r = await fetch(url, init);
      if (r.status === 429 || r.status === 529) gate.busy(Number(r.headers.get("retry-after")) || null);
      else if (r.ok) gate.ok();
      return r;
    } });

// ---- Fair use of each API key ----
// At most `limit` requests run at once on one key (the platform key is shared by every institute on credits, an
// institute's own key only by that institute), so a burst of 500 sheets queues here instead of tripping Claude's
// rate limit. When Claude still says it's busy, that key pauses for a short while before sending anything new.
const PLATFORM_LIMIT = Math.max(1, Number(process.env.AI_CONCURRENCY ?? 20));
const OWN_KEY_LIMIT = Math.max(1, Number(process.env.AI_CONCURRENCY_OWN_KEY ?? 4));
const BUSY_PAUSE_MS = Number(process.env.AI_BUSY_PAUSE_MS ?? 20000);
export class Gate {
  active = 0; pausedUntil = 0;
  /** Current limit: learns the key's real rate limit. Every "busy" answer from Claude lowers it (at most once every
   *  few seconds); a run of successful answers raises it again, up to `max`. */
  limit: number;
  private waiting: (() => void)[] = [];
  private lastCut = 0; private okStreak = 0;
  constructor(public max: number) { this.limit = max; }
  async acquire(): Promise<() => void> {
    for (;;) {
      const wait = this.pausedUntil - Date.now();
      if (wait > 0) { await new Promise((r) => setTimeout(r, Math.min(wait, 5000))); continue; }
      if (this.active < this.limit) break;
      await new Promise<void>((r) => this.waiting.push(r));
    }
    this.active++;
    let done = false;
    return () => { if (done) return; done = true; this.active--; this.wake(); };
  }
  /** Lets the next waiting request re-check whether it may start (it queues again if not). */
  private wake() { this.waiting.shift()?.(); }
  /** Claude answered "busy" (429/529): send fewer requests at once, and hold new ones back briefly. */
  busy(retryAfterSeconds: number | null) {
    const now = Date.now();
    this.okStreak = 0;
    if (now - this.lastCut > 3000) { this.limit = Math.max(1, Math.floor(this.limit * 0.75)); this.lastCut = now; }
    this.pause(Math.min(60_000, Math.max(1000, (retryAfterSeconds ?? 2) * 1000)));
  }
  /** A request went through: after `limit` of them in a row, allow one more at once. */
  ok() { if (++this.okStreak >= this.limit && this.limit < this.max) { this.limit++; this.okStreak = 0; this.wake(); } }
  pause(ms: number) { this.pausedUntil = Math.max(this.pausedUntil, Date.now() + ms); }
  get queued() { return this.waiting.length; }
}
/** For the health page: requests running and waiting on each key (keys are never shown). */
export const aiGateStats = () => [...clients.entries()].map(([k, v]) => ({ key: k === PLATFORM_KEY ? "platform" : "institute key",
  running: v.gate.active, waiting: v.gate.queued, limit: v.gate.limit, max: v.gate.max, paused: v.gate.pausedUntil > Date.now() }));

/** The platform's Claude key: used for every institute that hasn't added its own key. */
export const PLATFORM_KEY = (process.env.PLATFORM_CLAUDE_KEY ?? "").trim();

function clientFor(orgId: string): { client: Anthropic; gate: Gate } {
  const org = one<{ is_demo: number; claude_key_enc: string | null }>("SELECT is_demo, claude_key_enc FROM orgs WHERE id = ?", orgId);
  if (!org) throw new AiError("Institute not found.", false, false, "AI_OFF");
  if (org.is_demo) throw new AiError("AI features are switched off in the public demo institute. Create your own institute to use them.", false, false, "AI_OFF");
  // The institute's own key if it saved one (no credits charged); otherwise the platform's key (paid with credits).
  const key = decrypt(org.claude_key_enc) || PLATFORM_KEY;
  if (!key) throw new AiError("AI isn't available yet: the Veda Vidya team hasn't switched it on. An admin can add the institute's own Claude key in Settings → AI engine.", false, false, "AI_OFF");
  let c = clients.get(key);
  if (!c) { const gate = new Gate(key === PLATFORM_KEY ? PLATFORM_LIMIT : OWN_KEY_LIMIT); c = { client: makeClient(key, gate), gate }; clients.set(key, c); }
  return c;
}
export const forgetClients = () => clients.clear();

/** Returns a user-facing reason AI can't run for this institute, or null when it's ready. */
export function aiProblem(orgId: string): string | null {
  try { clientFor(orgId); return null; } catch (e) { return e instanceof AiError ? e.message : String(e); }
}

/** The error code for an SDK error (see lib/errors.ts). */
function codeOf(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "AI_KEY_REJECTED";
  if (e instanceof Anthropic.PermissionDeniedError) return "AI_NO_ACCESS";
  if (e instanceof Anthropic.RateLimitError || (e instanceof Anthropic.APIError && e.status === 529)) return "AI_BUSY";
  if (e instanceof Anthropic.BadRequestError) return /credit balance/i.test(e.message) ? "AI_NO_CREDIT" : "AI_REQUEST_INVALID";
  if (e instanceof Anthropic.APIConnectionTimeoutError) return "AI_TIMEOUT";
  if (e instanceof Anthropic.APIConnectionError) return "AI_NETWORK";
  return "AI_ERROR";
}

function describeError(e: unknown): string {
  if (e instanceof Anthropic.AuthenticationError) return "The Claude API key was rejected. Check it in Settings → AI engine.";
  if (e instanceof Anthropic.PermissionDeniedError) return "This API key doesn't have access to the model. Check your Anthropic Console plan.";
  if (e instanceof Anthropic.RateLimitError) return "Claude is busy for this API key (rate limit). Wait a minute, then click Evaluate again.";
  if (e instanceof Anthropic.BadRequestError) {
    if (/credit balance/i.test(e.message)) return "Your Anthropic account has no credits left. Add credits in the Anthropic Console, then try again.";
    return `Claude couldn't process this request: ${e.message}`;
  }
  if (e instanceof Anthropic.InternalServerError) return "Claude had a temporary problem. Please try again.";
  if (e instanceof Anthropic.APIConnectionTimeoutError) return "The request to Claude timed out. Please try again.";
  if (e instanceof Anthropic.APIConnectionError) return "Couldn't reach Claude. Check the server's internet connection and try again.";
  if (e instanceof Anthropic.APIError) return `Claude API error ${e.status}: ${e.message}`;
  return e instanceof Error ? e.message : String(e);
}

// One structured-output request, streamed (large outputs). Uses server-side refusal fallback;
// if the API rejects that option, retries once without it.
async function structured<T>(orgId: string, opts: {
  task: AiTask;
  system: string;
  content: Anthropic.Beta.BetaContentBlockParam[];
  format: ReturnType<typeof zodOutputFormat<any>>;
  effort: "low" | "medium" | "high";
  /** Output limit (thinking included): caps what the request can cost. */
  maxTokens?: number;
}): Promise<T> {
  const { client, gate } = clientFor(orgId);
  const model = modelFor(orgId, opts.task) ?? MODELS.sonnet;
  // When this runs inside a job, its time limit also cancels the request to Claude.
  const signal = jobContext()?.signal;
  const release = await gate.acquire();
  if (signal?.aborted) { release(); throw new AiError("The request to Claude was stopped (time limit reached).", true, false, "JOB_TIMEOUT"); }
  const run = async (withFallback: boolean, model_ = model) => {
    const params: any = {
      model: model_,
      max_tokens: opts.maxTokens ?? 64000,
      system: opts.system,
      output_config: { effort: opts.effort, format: opts.format },
      messages: [{ role: "user", content: opts.content }],
    };
    if (withFallback) { params.betas = ["server-side-fallback-2026-07-01"]; params.fallbacks = "default"; }
    const stream = client.beta.messages.stream(params, signal ? { signal } : undefined);
    // Usage is taken from the stream, so answers that turn out unreadable or cut off (still billed) are counted too.
    let seen: any = null;
    stream.on("streamEvent", (_e: unknown, snapshot: any) => { seen = snapshot; });
    let msg: any;
    try { msg = await stream.finalMessage(); }
    catch (e) {
      if (seen?.stop_reason === "max_tokens") throw new AiError("The response was too long. Try fewer questions or fewer pages.", false, false, "AI_TOO_LONG", e);
      throw e;
    } finally {
      const m = msg ?? seen;
      if (m?.usage) { recordUsage(orgId, opts.task, m.model ?? model_, m.usage); addSpend(costUsd(m.model ?? model_, m.usage)); }
    }
    if (msg.stop_reason === "refusal") throw new AiError("Claude declined this request.", false, false, "AI_REFUSED");
    if (msg.stop_reason === "max_tokens") throw new AiError("The response was too long. Try fewer questions or fewer pages.", false, false, "AI_TOO_LONG");
    if (msg.stop_reason === "schema_enforcement_failed") throw new AiError("Claude's answer couldn't be read. Please try again.", true, false, "AI_BAD_OUTPUT");
    const text = msg.content.filter((b: any) => b.type === "text").map((b: any) => b.text).join("");
    try { return opts.format.parse(text) as T; }
    catch (e) { throw new AiError("Claude's answer couldn't be read. Please try again.", true, false, "AI_BAD_OUTPUT", e); }
  };
  try {
    try { return await run(HAS_FALLBACK.has(model)); }
    catch (e) {
      if (e instanceof Anthropic.BadRequestError && /fallback|beta/i.test(e.message)) return await run(false);
      // A brand-new model may not have reached this Anthropic account yet: use the previous Sonnet meanwhile.
      if (e instanceof Anthropic.NotFoundError && model === "claude-sonnet-5-6") return await run(true, "claude-sonnet-5-5");
      throw e;
    }
  } catch (e) {
    if (e instanceof AiError) throw e;
    // The SDK checks structured output itself; an unreadable answer is worth another try.
    if (e instanceof Anthropic.AnthropicError && !(e instanceof Anthropic.APIError) && /parse/i.test(e.message))
      throw new AiError("Claude's answer couldn't be read. Trying again usually fixes this.", true, false, "AI_BAD_OUTPUT", e);
    const busy = e instanceof Anthropic.RateLimitError || (e instanceof Anthropic.APIError && e.status === 529);
    if (busy) gate.pause(BUSY_PAUSE_MS); // still busy after all the SDK's retries: give Claude a longer break
    if (signal?.aborted) throw new AiError("The request to Claude was stopped (time limit reached).", true, false, "JOB_TIMEOUT", e);
    throw new AiError(describeError(e), retryableError(e), busy, codeOf(e), e);
  } finally { release(); }
}

/** Checks a key without spending tokens: confirms the account can use every model the app may call. */
export async function verifyKey(apiKey: string): Promise<{ ok: true; model: string } | { ok: false; error: string }> {
  const c = new Anthropic({ apiKey, maxRetries: 1, timeout: 20000 });
  const names: string[] = [];
  for (const id of [...new Set(Object.values(MODELS))]) {
    try { const m = await c.models.retrieve(id); names.push((m as any).display_name ?? id); }
    catch (e) {
      if (e instanceof Anthropic.NotFoundError && (id === "claude-sonnet-5-6" || id === MODELS.opus)) continue; // Sonnet 5.5 stands in; Opus is only used in Opus mode
      if (e instanceof Anthropic.NotFoundError) return { ok: false, error: `The key works, but this account can't use ${id}.` };
      // While saving a key, say what to do about it here (not "check it in Settings", where the person already is).
      if (e instanceof Anthropic.AuthenticationError) return { ok: false, error: "Anthropic didn't accept this key. Copy the whole key again (it starts with sk-ant- and is shown in full only once, when you create it), check it hasn't been deleted or disabled, or create a new key at platform.claude.com → API keys." };
      return { ok: false, error: describeError(e) };
    }
  }
  return { ok: true, model: names.join(", ") };
}

/** Saves the tokens of one request, so Settings can show this month's AI bill. Never fails the request. */
function recordUsage(orgId: string, task: AiTask, model: string, u: any) {
  try {
    run(`INSERT INTO ai_usage (org_id, task, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens) VALUES (?,?,?,?,?,?,?)`,
      orgId, task, String(model).slice(0, 60), u?.input_tokens ?? 0, u?.output_tokens ?? 0, u?.cache_read_input_tokens ?? 0, u?.cache_creation_input_tokens ?? 0);
  } catch (e) { console.error("usage not recorded:", e); }
}

export interface PaperSpec {
  subject: string;
  board: string;
  class_level: string;
  topics: string;
  language: string;
  difficulty: "easy" | "medium" | "hard" | "mixed";
  duration_min: number;
  sections: { name: string; type: "mcq" | "numeric" | "short" | "long"; count: number; marks_each: number; negative_marks: number }[];
  notes?: string;
}

export async function generatePaper(orgId: string, spec: PaperSpec) {
  const layout = spec.sections
    .map((s, i) => `${i + 1}. "${s.name}": ${s.count} × ${s.type} questions, ${s.marks_each} marks each${s.negative_marks ? `, -${s.negative_marks} for wrong answers` : ""}`)
    .join("\n");
  return structured<{ title: string; instructions: string; sections: Section[] }>(orgId, {
    task: "paper",
    effort: "medium",
    format: zodOutputFormat(GeneratedPaper),
    system:
      "You are an expert paper-setter for Indian schools and coaching institutes (CBSE, ICSE, state boards, JEE, NEET, UPSC, CA). " +
      "You write original, unambiguous, syllabus-aligned questions with correct answers, worked solutions and step-wise marking rubrics " +
      "whose step marks add up exactly to each question's marks. Objective questions have exactly one correct option.",
    content: [{
      type: "text",
      text:
        `Create an original question paper.\n\nSubject: ${spec.subject}\nBoard/Exam: ${spec.board}\nClass/Level: ${spec.class_level}\n` +
        `Topics to cover: ${spec.topics}\nLanguage of questions: ${spec.language}\nDifficulty: ${spec.difficulty}\nDuration: ${spec.duration_min} minutes\n\n` +
        `Sections (follow exactly, in this order, with these exact counts and marks):\n${layout}\n` +
        (spec.notes ? `\nAdditional instructions from the teacher: ${spec.notes}\n` : "") +
        `\nNumber question ids sequentially across the paper (q1, q2, ...). Spread questions across the listed topics. For every question set topic to the chapter name only, and subtopic to the exact concept the question tests (specific enough that a teacher could re-teach just that, e.g. topic "Trigonometry", subtopic "Trigonometric ratios of complementary angles").`,
    }],
  });
}

const MIME: Record<string, string> = { ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".png": "image/png", ".webp": "image/webp", ".pdf": "application/pdf" };

/** Page images (storage keys) as content blocks. Older uploads may still be whole PDFs. */
async function fileBlocks(keys: string[], maxEdge?: number, parts?: PagePart[]): Promise<Anthropic.Beta.BetaContentBlockParam[]> {
  let total = 0;
  const out: Anthropic.Beta.BetaContentBlockParam[] = [];
  for (const [k, key] of keys.entries()) {
    const mime = MIME[path.extname(key).toLowerCase()];
    if (!mime) throw new AiError(`Unsupported file type: ${path.basename(key)}`, false, false, "FILE_PROBLEM");
    let buf: Buffer;
    try { buf = await storage.read(key); } catch (e) { throw new AiError(`An uploaded page is missing (page file ${path.basename(key)}). Please upload this sheet again.`, false, false, "PAGE_MISSING", e); }
    const isPdf = path.extname(key).toLowerCase() === ".pdf";
    if (maxEdge && !isPdf) buf = await sharp(buf).rotate().resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true }).jpeg({ quality: 82 }).toBuffer();
    const part = parts?.[k];
    if (part?.top !== undefined && !isPdf) {
      const { width, height } = await sharp(buf).metadata(), y0 = Math.max(0, Math.floor(part.top * height)), y1 = Math.min(height, Math.ceil((part.bottom ?? 1) * height));
      buf = await sharp(buf).extract({ left: 0, top: Math.min(y0, height - 1), width, height: Math.max(1, y1 - y0) }).jpeg({ quality: 88 }).toBuffer();
    }
    const data = buf.toString("base64");
    total += data.length;
    if (total > MAX_REQUEST_BYTES) throw new AiError("This answer sheet is too large to send in one go. Upload fewer or smaller pages.", false, false, "SHEET_TOO_LARGE");
    out.push(mime === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data } }
      : { type: "image", source: { type: "base64", media_type: (maxEdge ? "image/jpeg" : mime) as "image/jpeg", data } });
  }
  return out;
}

type MarkingPaper = { title: string; subject: string | null; sections: Section[]; marking_notes?: string | null };
const answerKey = (paper: MarkingPaper) => paper.sections.flatMap((s) => s.questions).map((q) => ({
  id: q.id, type: q.type, marks: q.marks, negative_marks: q.negative_marks, question: q.text,
  options: q.options.length ? q.options : undefined,
  correct_option: q.correct_option, numeric_answer: q.numeric_answer,
  model_solution: q.solution, rubric: q.rubric,
}));
const teacherRules = (paper: MarkingPaper) => (paper.marking_notes?.trim()
  ? `The teacher's own marking rules (follow them; they override general habits but never the rubric's maximum marks):\n${paper.marking_notes.trim()}\n\n` : "");
/** How to grade: shared by the first marking and the second check, so both follow the same rules. */
const GRADING_RULES =
  "You are a meticulous, fair examiner grading handwritten answer sheets like an experienced teacher. " +
  "Read the student's handwriting carefully (including Hindi/Sanskrit/regional scripts, formulas and diagrams). " +
  "Grade every question in the answer key: award step-wise partial credit strictly according to the rubric, accept valid alternative methods, " +
  "and never award more than a step's maximum. For objective questions award full marks if correct, minus negative_marks if wrong, 0 if unattempted. " +
  "If a question is not attempted, mark attempted=false with 0 marks. If handwriting is unclear, give your best reading and set confidence to low. " +
  "marks_awarded must equal the sum of awarded step marks (or the objective result). " +
  // How board examiners apply a marking scheme: no marks lost for style, none given for a wrong part.
  "Apply the rubric the way an experienced board examiner does. Give credit for the idea or method, not for matching the model solution's words: " +
  "different wording, language or spelling mistakes, untidy or crossed-out work and skipped trivial steps lose nothing when the meaning is right. " +
  "A correct method with an arithmetic slip loses only the marks of the step where the slip is; when a later step correctly uses that wrong value, give it its marks, " +
  "so one mistake is never punished twice. A missing or wrong unit costs at most half a mark in an answer, unless the rubric says otherwise. Half marks are allowed. Never deduct for something the rubric doesn't ask for. " +
  "Judge every sub-part (a, b, c or i, ii, iii) on its own: work out the correct result yourself and compare it with what the student wrote. " +
  "Using the wrong quantity or formula is a mistake in method, not a slip, and earns nothing for that step; a wrong statement earns nothing, however confident. " +
  "Before you take marks away, read that part of the handwriting again; before you give full marks, make sure every part is answered and correct. " +
  "For every question where marks were lost, classify the main cause in mistake_type and name the exact slip in mistake_note, " +
  "so the student knows precisely what to fix. Use mistake_type none only for full marks. ";

/**
 * Marks one student's sheet. With `part`, these files are only some pages of a longer sheet (chunked grading):
 * pages keep their real numbers, and questions whose answers aren't on these pages come back as not attempted.
 */
export async function evaluateSheet(orgId: string, paper: MarkingPaper, files: string[], part?: { first: number; total: number }, limits: { effort?: "medium"; maxTokens?: number } = {}) {
  if (!files.length) throw new AiError("No pages uploaded for this student.", false, false, "NO_PAGES");
  // Number every page so the model can say where each answer is (for drawing ticks and marks on the sheet).
  const first = part?.first ?? 1;
  const blocks = (await fileBlocks(files)).flatMap((b, i) => [{ type: "text" as const, text: b.type === "image" ? `Page ${first + i}:` : `Pages from file ${first + i} (PDF):` }, b]);
  return structured<import("./schemas.js").SheetEvaluation>(orgId, {
    task: "marking",
    effort: limits.effort ?? "high",
    maxTokens: limits.maxTokens,
    format: zodOutputFormat(SheetEvaluation),
    system: GRADING_RULES +
      "For every question also give its location on the pages: the page where the answer ends, the answer's top and bottom, " +
      "and the point just right of the final answer where a teacher would write the tick or cross, all as fractions of that page's size.",
    content: [
      ...blocks,
      {
        type: "text",
        text: `These pages are one student's answer sheet for "${paper.title}" (${paper.subject ?? ""}).\n\nAnswer key with rubrics (JSON):\n${JSON.stringify(answerKey(paper))}\n\n` +
          teacherRules(paper) +
          (part ? `These are pages ${first}–${first + files.length - 1} of the student's ${part.total}-page sheet; the other pages are marked separately. ` +
            `Grade only answers written on these pages; for a question whose answer is not on these pages, set attempted=false, 0 marks and empty annotations. ` +
            `If an answer starts or ends outside these pages, grade the part you can see and set confidence to low.\n\n` : "") +
          `Evaluate every question in the answer key, in order.`,
      },
    ],
  });
}

/**
 * The second check: a stronger model marks only the doubtful answers again, on its own (it isn't told the first marks).
 * `paper` holds just those questions and `pages` just the pages they are on. The reply is short (marks and reasons only).
 * With read = "again", the low-cost model marks the whole sheet a second time, to find the answers worth checking.
 */
export async function recheckAnswers(orgId: string, paper: MarkingPaper, pages: PagePart[], totalPages: number, maxTokens: number, read: "stronger" | "again" = "stronger") {
  const blocks = (await fileBlocks(pages.map((p) => p.file), RECHECK_EDGE, pages)).flatMap((b, i) => [{ type: "text" as const, text: b.type === "image" ? `Page ${pages[i].n}:` : `Pages from file ${pages[i].n} (PDF):` }, b]);
  return structured<SheetRecheckResult>(orgId, {
    task: read === "again" ? "marking" : "recheck",
    effort: read === "again" ? "high" : "medium",
    maxTokens,
    format: zodOutputFormat(SheetRecheck),
    system: GRADING_RULES,
    content: [
      ...blocks,
      {
        type: "text",
        text: `These pages are from one student's answer sheet for "${paper.title}" (${paper.subject ?? ""}).\n\nAnswer key with rubrics (JSON):\n${JSON.stringify(answerKey(paper))}\n\n` +
          teacherRules(paper) +
          (pages.some((p) => p.top !== undefined) ? "The images are cut from the sheet around these answers, so parts of other answers may show: ignore them. " +
            "If an answer isn't in the images at all, set attempted=false, 0 marks and confidence low.\n\n"
          : pages.length < totalPages ? `Only ${pages.length} of the sheet's ${totalPages} pages are shown: the ones where these answers were found. ` +
            `If part of an answer seems to be on a page you can't see, grade what you can see and set confidence to low.\n\n` : "") +
          (read === "again" ? "Evaluate every question in the answer key, in order."
            : "The answer key lists only some of the paper's questions. Evaluate each of them, in order, and ignore other answers on the pages."),
      },
    ],
  });
}

export interface ImportMeta { subject?: string; board?: string; class_level?: string; language?: string; notes?: string;
  /** The teacher's own marking rules ("custom evaluation criteria"); applied when writing each rubric. */
  marking_notes?: string;
  /** Where correct answers come from: AI solves them, they are printed in the paper itself, or a separate key was uploaded. */
  key_mode?: "auto" | "in_paper" | "separate" }

/** Reads an existing question paper (photos/PDF) and, optionally, its answer key, into an editable paper. */
export async function importPaper(orgId: string, paperFiles: string[], keyFiles: string[], meta: ImportMeta) {
  if (!paperFiles.length) throw new AiError("Upload at least one page of the question paper.");
  const paperBlocks = (await fileBlocks([...paperFiles, ...keyFiles])).flatMap((b, i) =>
    [{ type: "text" as const, text: i < paperFiles.length ? `Paper page ${i + 1}:` : `Key page ${i - paperFiles.length + 1}:` }, b]);
  const qBlocks = paperBlocks.slice(0, paperFiles.length * 2);
  const kBlocks = paperBlocks.slice(paperFiles.length * 2);
  return structured<{ title: string; instructions: string; sections: Section[] }>(orgId, {
    task: "paper",
    effort: "high",
    format: zodOutputFormat(GeneratedPaper),
    system:
      "You digitise question papers for Indian schools and coaching institutes. Transcribe every question exactly as printed " +
      "(keep the original wording, language, numbering order, options, sections and marks). Never invent, drop or merge questions. " +
      "Use the answer key when provided; otherwise solve each question carefully yourself. For every question write a worked solution " +
      "and a step-wise marking rubric whose step marks add up exactly to the question's marks, with separate steps for each sub-part " +
      "(a, b, c or i, ii, iii) that name the expected result. If a question's marks are not printed, " +
      "use the section's marking or a sensible value and mention it in the paper instructions.",
    content: [
      { type: "text", text: "QUESTION PAPER pages:" },
      ...qBlocks,
      ...(kBlocks.length ? [{ type: "text" as const, text: "ANSWER KEY / MARKING SCHEME pages:" }, ...kBlocks] : []),
      {
        type: "text",
        text:
          `Transcribe this question paper into the required structure.\n` +
          (meta.subject ? `Subject: ${meta.subject}\n` : "") + (meta.board ? `Board/Exam: ${meta.board}\n` : "") +
          (meta.class_level ? `Class: ${meta.class_level}\n` : "") + (meta.language ? `Language: ${meta.language}\n` : "") +
          (meta.notes ? `Teacher's note: ${meta.notes}\n` : "") +
          (meta.marking_notes?.trim() ? `The teacher's own marking rules (write every rubric so it follows them): ${meta.marking_notes.trim()}\n` : "") +
          `Number question ids sequentially (q1, q2, ...). For every question set topic to the chapter name only, and subtopic to the exact concept the question tests (specific enough that a teacher could re-teach just that, e.g. topic "Trigonometry", subtopic "Trigonometric ratios of complementary angles"). Use type mcq for single-correct multiple choice (exactly 4 options when the paper has 4; ` +
          `if it has a different number of options, still list them all), numeric for numerical-answer questions, short or long for written answers. ` +
          (kBlocks.length ? "Take correct answers and marking from the answer key."
            : meta.key_mode === "in_paper" ? "The correct answers / solutions are printed in this same PDF (e.g. after the questions, or marked on them): extract them, and solve only where none is given."
            : "No answer key was provided: solve each question yourself."),
      },
    ],
  });
}

export type AssistAction = "refine" | "regenerate" | "rewrite";
/**
 * AI help on one question in the paper editor. refine: improve the solution and marking as the teacher asks;
 * regenerate: a fresh worked solution and marking scheme; rewrite: a new version of the question itself (same type and marks).
 */
export async function assistQuestion(orgId: string, ctx: { subject: string | null; class_level: string | null; board: string | null; language: string; marking_notes?: string | null;
  question: import("./schemas.js").Question; action: AssistAction; instruction?: string | null }) {
  const q = ctx.question;
  const goal = ctx.action === "refine" ? "Improve the worked solution and the step-wise marking scheme of this question as the teacher asks. Keep the question itself, its options and its answer unchanged unless the teacher's request says they are wrong."
    : ctx.action === "regenerate" ? "Write a fresh, correct worked solution and step-wise marking scheme for this question. Keep the question, its options and its answer unchanged (fix the answer only if it is wrong)."
    : "Write a new version of this question that tests the same concept at the requested difficulty, with a correct answer, worked solution and marking scheme.";
  return structured<import("./schemas.js").Question>(orgId, {
    task: "paper",
    effort: "high",
    format: zodOutputFormat(Question),
    system: "You are an experienced Indian school and coaching teacher who writes clear, correct questions, worked solutions and fair step-wise marking schemes. " +
      "Write maths in LaTeX between $...$. Rubric step marks must add up exactly to the question's marks.",
    content: [{
      type: "text",
      text: `Improve one question of a paper.\n${goal}\n` +
        `Subject: ${ctx.subject ?? "-"} · Class: ${ctx.class_level ?? "-"} · Board: ${ctx.board ?? "-"} · Language: ${ctx.language}\n` +
        (ctx.marking_notes?.trim() ? `The teacher's own marking rules (the marking scheme must follow them): ${ctx.marking_notes.trim()}\n` : "") +
        (ctx.instruction?.trim() ? `The teacher asks: ${ctx.instruction.trim()}\n` : "") +
        `Keep id "${q.id}", type "${q.type}", marks ${q.marks} and negative_marks ${q.negative_marks}.\n` +
        `The question now (JSON):\n${JSON.stringify(q)}`,
    }],
  });
}

/**
 * Finds the student on each scanned answer-sheet page from its header (name / roll number written at the top).
 * `pages` are the tops of the pages (cropped, small). Returns what was read and the matching roster id, if any.
 */
export async function identifyPages(orgId: string, roster: { id: string; name: string; roll: string | null }[], pages: { n: number; image: Buffer }[]) {
  const content: Anthropic.Beta.BetaContentBlockParam[] = pages.flatMap((p) => [
    { type: "text" as const, text: `Page ${p.n}:` },
    { type: "image" as const, source: { type: "base64" as const, media_type: "image/jpeg" as const, data: p.image.toString("base64") } },
  ]);
  content.push({
    type: "text",
    text: `Find the student on each answer-sheet page.\nThese are the tops of scanned pages, in order. A student's first page usually has their name and/or roll number written in a header box; ` +
      `their later pages usually don't. For every page above say whether it starts a new student's sheet, what name and roll number are written (empty if none), ` +
      `and which student in the class list it belongs to (student_id, or empty if you can't tell). Match names loosely (spelling, initials, Hindi script) and roll numbers exactly.\n` +
      `Class list (JSON): ${JSON.stringify(roster.map((r) => ({ student_id: r.id, name: r.name, roll: r.roll })))}`,
  });
  return structured<import("./schemas.js").PageIdentification>(orgId, {
    task: "identify", effort: "low", format: zodOutputFormat(PageIdentification),
    system: "You read the header of scanned answer sheets to find whose sheet each page is. Never guess a student without evidence on the page: use an empty student_id and low confidence instead.",
    content,
  });
}

/** Names the chapter and exact sub-topic of each question of an existing paper (for papers made before sub-topics existed). */
export async function tagSubtopics(orgId: string, paper: { subject: string | null; class_level: string | null; questions: { id: string; text: string; topic: string; solution: string }[] }) {
  return structured<import("./schemas.js").SubtopicTags>(orgId, {
    task: "tagging",
    effort: "low",
    format: zodOutputFormat(SubtopicTags),
    system: "You are an experienced Indian school and coaching teacher. You classify exam questions by chapter and the exact concept they test.",
    content: [{
      type: "text",
      text: `Subject: ${paper.subject ?? "-"}\nClass: ${paper.class_level ?? "-"}\n\nQuestions (JSON):\n${JSON.stringify(paper.questions)}\n\n` +
        `Name the exact sub-topic of every question, keeping each id. Keep the given topic as the chapter name unless it is clearly wrong or empty. ` +
        `The sub-topic must be the specific concept a teacher would re-teach (not the chapter name again), in a few words. Use the same sub-topic name for questions on the same concept.`,
    }],
  });
}

export interface LostQuestion {
  question: string; topic: string; marks: number; awarded: number; mistake_type: string; mistake_note: string;
  missed_steps: string[]; student_wrote: string; feedback: string;
}

/** A personal Fix-it set: practice now on exactly what was lost, plus a later check-up on the same skills. */
export async function generatePractice(orgId: string, ctx: {
  studentFirstName: string; subject: string | null; classLevel: string | null; language: string; lost: LostQuestion[];
  practiceCount: number; checkupCount: number;
}) {
  return structured<import("./schemas.js").PracticePlan>(orgId, {
    task: "practice",
    effort: "medium",
    format: zodOutputFormat(PracticePlan),
    system:
      "You are a caring, expert tutor for Indian school and coaching students. You design short, targeted practice that fixes the " +
      "specific mistakes a student made in a test. Every question must be auto-markable (single-correct MCQ with 4 options, or numeric), " +
      "unambiguous, correct, at the student's level, and aimed at one of the listed mistakes. Order practice from easier to harder. " +
      "Explanations teach the exact step the student got wrong in 2-4 short sentences. Check-up questions test the same skills with new numbers " +
      "and contexts (never repeat practice questions) so that improvement can be measured.",
    content: [{
      type: "text",
      text:
        `Student: ${ctx.studentFirstName}\nSubject: ${ctx.subject ?? "-"}\nClass: ${ctx.classLevel ?? "-"}\nWrite questions in: ${ctx.language}\n\n` +
        `Questions where the student lost marks (JSON):\n${JSON.stringify(ctx.lost)}\n\n` +
        `Create a Fix-it practice plan with exactly ${ctx.practiceCount} practice questions (ids p1..p${ctx.practiceCount}) and exactly ` +
        `${ctx.checkupCount} check-up questions (ids c1..c${ctx.checkupCount}). Give more questions to the mistakes that cost the most marks.`,
    }],
  });
}

/** One brief per test for the teacher: the class's main misconceptions and how to re-teach them tomorrow. */
export async function generateBrief(orgId: string, ctx: {
  title: string; subject: string | null; students: number; questions: unknown[]; examples: unknown[]; mistakeTotals: Record<string, number>;
}) {
  return structured<import("./schemas.js").ReteachBrief>(orgId, {
    task: "brief",
    effort: "medium",
    format: zodOutputFormat(ReteachBrief),
    system:
      "You are an experienced head of department helping a teacher plan tomorrow's lesson after a test. Identify the 2-4 misconceptions " +
      "that cost the class the most marks, using the per-question statistics and real (anonymised) student answers provided. " +
      "Never include student names. Re-teach plans must be practical for a normal classroom, about 10 minutes each.",
    content: [{
      type: "text",
      text:
        `Test: ${ctx.title} (${ctx.subject ?? ""}), ${ctx.students} students marked.\n\n` +
        `Marks lost by mistake type across the class: ${JSON.stringify(ctx.mistakeTotals)}\n\n` +
        `Per-question results (JSON):\n${JSON.stringify(ctx.questions)}\n\n` +
        `Sample anonymised wrong answers (JSON):\n${JSON.stringify(ctx.examples)}\n\nWrite the re-teach brief.`,
    }],
  });
}
