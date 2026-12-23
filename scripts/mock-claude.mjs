// A stand-in for the Anthropic Messages API, used only for testing without a real key.
// Mirrors the real API's streaming format and its limits, and can inject 429/529 errors.
// Usage: MOCK_PORT=4999 MOCK_FAIL_RATE=0.2 node scripts/mock-claude.mjs
import http from "node:http";

const PORT = Number(process.env.MOCK_PORT ?? 4999);
const FAIL_RATE = Number(process.env.MOCK_FAIL_RATE ?? 0);
const VALID_KEY = /^sk-ant-test-valid/;
const stats = { messages: 0, failsInjected: 0, models: 0, rejected: [] };
const mode = { garbage: 0 };

const send = (res, status, body, headers = {}) => { res.writeHead(status, { "content-type": "application/json", "request-id": "req_mock", ...headers }); res.end(JSON.stringify(body)); };
const apiError = (res, status, type, message, headers) => send(res, status, { type: "error", error: { type, message } }, headers);

function checkSchema(node, where = "$") {
  // Structured outputs require closed objects; make sure the app's schemas satisfy that.
  if (!node || typeof node !== "object") return;
  if (node.type === "object" && node.additionalProperties !== false) throw new Error(`schema object at ${where} must set additionalProperties:false`);
  if (node.type === "object" && node.properties) {
    const req = new Set(node.required ?? []);
    for (const k of Object.keys(node.properties)) if (!req.has(k)) throw new Error(`schema property ${where}.${k} must be required`);
  }
  for (const [k, v] of Object.entries(node)) if (v && typeof v === "object") checkSchema(v, `${where}.${k}`);
}

const rnd = (a, b) => a + Math.random() * (b - a);
const half = (x) => Math.round(x * 2) / 2;

function paperFrom(text) {
  const lines = [...text.matchAll(/\d+\. "([^"]+)": (\d+) × (\w+) questions, ([\d.]+) marks each(?:, -([\d.]+))?/g)];
  let n = 0;
  return {
    title: "Mock Paper",
    instructions: "Answer all questions.",
    sections: lines.map(([, name, count, type, marks, neg]) => ({
      name, instructions: "",
      questions: Array.from({ length: Number(count) }, () => {
        n++;
        const m = Number(marks);
        return {
          id: `q${n}`, type, text: `Mock question ${n}`, options: type === "mcq" ? ["A", "B", "C", "D"] : [],
          correct_option: type === "mcq" ? n % 4 : null, numeric_answer: type === "numeric" ? n * 2 : null,
          marks: m, negative_marks: Number(neg ?? 0), difficulty: "medium", topic: ["Algebra", "Geometry", "Trigonometry"][n % 3],
          subtopic: ["Linear equations in two variables", "Similar triangles (BPT)", "Trigonometric identities"][n % 3],
          solution: "Mock solution", rubric: [{ step: "Method", marks: m / 2 }, { step: "Answer", marks: m / 2 }],
        };
      }),
    })),
  };
}

function practiceFrom(text) {
  stats.practice = (stats.practice ?? 0) + 1;
  const n = Number(text.match(/exactly (\d+) practice questions/)[1]), m = Number(text.match(/exactly (\d+) check-up questions/)[1]);
  const lost = JSON.parse(text.split("Questions where the student lost marks (JSON):\n")[1].split("\n\nCreate a Fix-it")[0]);
  if (!Array.isArray(lost) || !lost.length || !lost[0].question) throw new Error("practice prompt missing lost questions");
  const q = (id, i) => i % 2 ? { id, type: "numeric", text: `Compute ${i} × 6`, options: [], correct_option: null, numeric_answer: i * 6, topic: lost[0].topic, targets: lost[0].mistake_type, explanation: "Multiply step by step." }
    : { id, type: "mcq", text: `Which is right? (${i})`, options: ["A", "B", "C", "D"], correct_option: 2, numeric_answer: null, topic: lost[0].topic, targets: lost[0].mistake_type, explanation: "C follows from the rule." };
  return { focus: "We'll fix the steps you missed.", practice: Array.from({ length: n }, (_, i) => q(`p${i + 1}`, i + 1)), checkup: Array.from({ length: m }, (_, i) => q(`c${i + 1}`, i + 1)) };
}

function tagsFrom(text) {
  stats.tags = (stats.tags ?? 0) + 1;
  const qs = JSON.parse(text.split("Questions (JSON):\n")[1].split("\n\nName the exact")[0]);
  return { questions: qs.map((q, i) => ({ id: q.id, topic: q.topic || "Chapter", subtopic: `Concept ${(i % 3) + 1} of ${q.topic || "Chapter"}` })) };
}

function briefFrom(text) {
  stats.brief = (stats.brief ?? 0) + 1;
  return { summary: "The class did well on recall but lost marks on multi-step questions.",
    misconceptions: [{ title: "Skipping working in proofs", explanation: "Students jump to the answer.", students_affected: 7, example: "x = 3 so done", reteach_plan: "Model one full proof, then pair work.", check_question: "Prove √3 is irrational." }],
    next_steps: ["Re-test Q4 type next week"] };
}

function importedPaper(content, hasKey) {
  const pages = content.filter((b) => b.type === "image" || b.type === "document").length;
  stats.lastImport = { pages, hasKey };
  const mk = (n, type, marks) => ({ id: `q${n}`, type, text: `Printed question ${n}`, options: type === "mcq" ? ["A", "B", "C", "D"] : [],
    correct_option: type === "mcq" ? 1 : null, numeric_answer: null, marks, negative_marks: 0, difficulty: "medium", topic: "Imported", subtopic: n % 2 ? "Imported concept A" : "Imported concept B",
    solution: hasKey ? "From answer key" : "Solved", rubric: [{ step: "Working", marks: marks / 2 }, { step: "Answer", marks: marks / 2 }] });
  return { title: "Imported Unit Test", instructions: "All questions compulsory.", sections: [
    { name: "Section A", instructions: "", questions: [mk(1, "mcq", 1), mk(2, "mcq", 1)] },
    { name: "Section B", instructions: "", questions: [mk(3, "short", 3), mk(4, "long", 5)] }] };
}

function evaluationFrom(text, pages = 1) {
  const key = JSON.parse(text.split("Answer key with rubrics (JSON):\n")[1].split("\n\n")[0]);
  const labels = [...text.matchAll(/^Page (\d+):$/gm)].map((m) => Number(m[1]));
  const pageNo = (k) => labels[k] ?? k + 1;
  const part = /These are pages \d+/.test(text);
  const perPage = Math.max(1, Math.ceil(key.length / Math.max(1, pages)));
  return {
    student_name_on_sheet: null,
    questions: key.map((q, i) => {
      const page = pageNo(Math.floor(i / perPage)), slot = i % perPage, h = 0.8 / perPage, top = 0.12 + slot * h;
      const location = { page, top, bottom: top + h * 0.8, mark_x: 0.55 + (i % 3) * 0.05, mark_y: top + h * 0.6 };
      const steps = (q.rubric ?? []).map((r) => ({ step: r.step, max_marks: r.marks, awarded: half(rnd(0, r.marks)),
        comment: "You used $\\lambda_0 = \\frac{hc}{\\phi_0}$ with $hc \\approx 1240\\ \\text{eV nm}$, giving $\\lambda_0 = \\frac{1240}{4.65} \\approx 266$ nm. Your working and units are clear." }));
      const sum = steps.reduce((t, s) => t + s.awarded, 0);
      // Occasionally over-award, to prove the app clamps marks to the paper's maximum.
      const types = ["concept", "careless", "incomplete", "presentation"];
      const mt = sum >= q.marks ? "none" : types[Math.floor(Math.random() * types.length)];
      return { question_id: q.id, attempted: true, transcription: "x = 3", steps, marks_awarded: Math.random() < 0.1 ? q.marks + 5 : sum,
        max_marks: q.marks, feedback: "Mock feedback", confidence: mode.lowConfidence && !part ? "low" : Math.random() < 0.1 ? "low" : "high",
        mistake_type: mt, mistake_note: mt === "none" ? "" : `Mock ${mt} mistake`, location,
        annotations: mt === "none" ? [] : [{ page, bbox: { x: 0.12, y: top, w: 0.5, h: h * 0.4 }, text: "Units missing", mark: "cross" }] };
    }),
    overall_feedback: "You handled most of the paper well.\n- Correct use of $E = \\frac{hc}{\\lambda}$ in the photoelectric questions.\n- Recheck units when converting Å to nm.", strengths: ["Algebra"], gaps: ["Trigonometry"],
  };
}

// The mock can't read handwriting: it pretends the class was scanned in roll order with mode.identify.per pages each
// (default 2). Pages listed in mode.identify.unreadable come back unknown.
function identifyFrom(text) {
  const roster = JSON.parse(text.split("Class list (JSON): ")[1]);
  const pages = [...text.matchAll(/^Page (\d+):$/gm)].map((m) => Number(m[1]));
  const per = mode.identify?.per ?? 2, unreadable = new Set(mode.identify?.unreadable ?? []);
  return { pages: pages.map((n) => {
    const st = roster[Math.floor((n - 1) / per)];
    const first = (n - 1) % per === 0;
    if (!st || unreadable.has(n)) return { page: n, first_page: first, name_written: "", roll_written: "", student_id: "", confidence: "low" };
    return { page: n, first_page: first, name_written: first ? st.name : "", roll_written: first ? String(st.roll ?? "") : "", student_id: st.student_id, confidence: first ? "high" : "medium" };
  }) };
}

function assistFrom(text) {
  const q = JSON.parse(text.split("The question now (JSON):\n")[1]);
  const rewrite = /Write a new version of this question/.test(text);
  const asked = (text.match(/The teacher asks: (.*)/) ?? [])[1] ?? "";
  // Deliberately off by 1 mark so the app has to fix the rubric total.
  return { ...q, text: rewrite ? `Rewritten: ${q.text}` : q.text, difficulty: rewrite ? "hard" : q.difficulty,
    solution: `${rewrite ? "New" : "Improved"} solution${asked ? ` (${asked})` : ""}: $x = 3$ because $2x = 6$.`,
    rubric: [{ step: "Writes the equation", marks: q.marks / 2 }, { step: "Solves for x", marks: q.marks / 2 + 1 }] };
}

// A picture costs one token per 28 x 28 pixel square. Whole pages are billed as ~3,700; strips cut from a page (wider than tall) by their size.
function imageTokens(b) {
  const d = b.source?.data && b.source.media_type === "image/jpeg" ? Buffer.from(b.source.data, "base64") : null;
  for (let i = 2; d && i + 9 < d.length && d[i] === 0xff; i += 2 + d.readUInt16BE(i + 2))
    if (d[i + 1] >= 0xc0 && d[i + 1] <= 0xc2) { const h = d.readUInt16BE(i + 5), w = d.readUInt16BE(i + 7); return w > h ? Math.ceil(w / 28) * Math.ceil(h / 28) : 3700; }
  return 3700;
}
// Bills like the real thing: ~3,700 tokens a page photo, text by length, and "thinking" per question on top of the answer
// (mode.thinking tokens each). An answer that would pass max_tokens is cut off there, and still billed.
function streamText(res, model, text, body) {
  const parts = body?.messages?.[0]?.content ?? [];
  const input = 300 + parts.reduce((t, b) => t + (b.type === "text" ? Math.ceil(b.text.length / 3) : imageTokens(b)), 0);
  const questions = (text.match(/"question_id"/g) ?? []).length;
  let output = Math.ceil(text.length / 3) + questions * (mode.thinking ?? 250), stop = "end_turn";
  // Test control: the next mode.tooLong markings of a sheet "think" until they are cut off.
  if (mode.tooLong > 0 && parts.some((b) => /one student's answer sheet/.test(b.text ?? ""))) { mode.tooLong--; output = (body?.max_tokens ?? 64000) + 1; stats.tooLong = (stats.tooLong ?? 0) + 1; }
  if (body?.max_tokens && output > body.max_tokens) { output = body.max_tokens; stop = "max_tokens"; text = text.slice(0, 200); }
  res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", "request-id": "req_mock" });
  const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  ev("message_start", { message: { id: "msg_mock", type: "message", role: "assistant", model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: input, output_tokens: 1 } } });
  ev("content_block_start", { index: 0, content_block: { type: "text", text: "" } });
  for (let i = 0; i < text.length; i += 400) ev("content_block_delta", { index: 0, delta: { type: "text_delta", text: text.slice(i, i + 400) } });
  ev("content_block_stop", { index: 0 });
  ev("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: output } });
  ev("message_stop", {});
  res.end();
}

let inFlight = 0;
const recent = [];
const emails = [];
http.createServer((req, res) => {
  const chunks = [];
  req.on("data", (c) => chunks.push(c));
  req.on("end", () => {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/__stats") return send(res, 200, stats);
    // Test control: the text of the latest requests (to check what the app told the model).
    if (url.pathname === "/__recent") return send(res, 200, recent);
    // Test control: the next N answers are unreadable text (to exercise the app's job retries).
    // Test control: back to the starting behaviour.
    if (url.pathname === "/__reset") { for (const k of Object.keys(mode)) delete mode[k]; mode.garbage = 0; return send(res, 200, mode); }
    if (url.pathname === "/__mode") { try { Object.assign(mode, JSON.parse(Buffer.concat(chunks).toString() || "{}")); } catch { /* ignore */ } return send(res, 200, mode); }
    // ---- Stand-in for the Resend email API (RESEND_BASE_URL=http://localhost:4999, key starting re_test) ----
    if (url.pathname === "/__emails") return send(res, 200, emails);
    if (req.method === "POST" && url.pathname === "/emails") {
      if (!/^Bearer re_test/.test(String(req.headers.authorization ?? ""))) return send(res, 401, { statusCode: 401, name: "validation_error", message: "API key is invalid" });
      let m; try { m = JSON.parse(Buffer.concat(chunks).toString()); } catch { return send(res, 422, { statusCode: 422, message: "bad json" }); }
      if (!m.from || !Array.isArray(m.to) || !m.to.length || !m.subject || !(m.html || m.text)) return send(res, 422, { statusCode: 422, name: "validation_error", message: "Missing from/to/subject/body" });
      if (mode.emailFail > 0) { mode.emailFail--; return send(res, 500, { statusCode: 500, message: "Internal server error" }); }
      if ((mode.rejectEmail ?? []).includes(m.to[0])) return send(res, 422, { statusCode: 422, name: "validation_error", message: `Invalid \`to\` field: ${m.to[0]}` });
      const id = `re_mock_${emails.length + 1}`;
      emails.push({ id, from: m.from, to: m.to, subject: m.subject, reply_to: m.reply_to ?? null, text: m.text ?? "", html: m.html ?? "",
        attachments: (m.attachments ?? []).map((a) => { const b = Buffer.from(a.content ?? "", "base64"); return { filename: a.filename, bytes: b.length, pdf: b.subarray(0, 5).toString() === "%PDF-" }; }) });
      return send(res, 200, { id });
    }
    const key = req.headers["x-api-key"] ?? String(req.headers.authorization ?? "").replace(/^Bearer /, "");
    if (!key || !VALID_KEY.test(String(key))) return apiError(res, 401, "authentication_error", "invalid x-api-key");
    // Test control: keys listed in mode.revoked stop working (a school's key revoked after it was saved).
    if ((mode.revoked ?? []).includes(String(key))) return apiError(res, 401, "authentication_error", "invalid x-api-key");

    if (req.method === "GET" && url.pathname.startsWith("/v1/models/")) {
      stats.models++;
      const id = decodeURIComponent(url.pathname.split("/").pop());
      return send(res, 200, { type: "model", id, display_name: "Claude (mock)", created_at: "2026-01-01T00:00:00Z" });
    }
    if (req.method === "POST" && url.pathname === "/v1/messages") {
      const raw = Buffer.concat(chunks);
      if (raw.length > 32 * 1024 * 1024) return apiError(res, 413, "request_too_large", "Request exceeds the maximum allowed size");
      let body;
      try { body = JSON.parse(raw.toString()); } catch { return apiError(res, 400, "invalid_request_error", "bad json"); }
      const reject = (m) => { stats.rejected.push(m); return apiError(res, 400, "invalid_request_error", m); };
      if (!body.model || !body.max_tokens || !Array.isArray(body.messages)) return reject("missing model/max_tokens/messages");
      if (!body.stream) return reject("expected a streaming request");
      const fmt = body.output_config?.format;
      if (fmt?.type !== "json_schema" || !fmt.schema) return reject("expected output_config.format json_schema");
      try { checkSchema(fmt.schema); } catch (e) { return reject(String(e.message)); }
      const content = body.messages[0].content;
      for (const b of content) {
        if (b.type === "image") {
          const bytes = Buffer.from(b.source.data, "base64").length;
          if (bytes > 5 * 1024 * 1024) return reject(`image exceeds 5 MB maximum: ${bytes} bytes`);
          if (!["image/jpeg", "image/png", "image/webp", "image/gif"].includes(b.source.media_type)) return reject("bad media type");
        }
        if (b.type === "document" && b.source.media_type !== "application/pdf") return reject("bad document type");
      }
      // Load-test controls: answer after mode.latency ms, and refuse (429) above mode.maxInFlight requests at once.
      if (mode.maxInFlight && inFlight >= mode.maxInFlight) { stats.throttled = (stats.throttled ?? 0) + 1; return apiError(res, 429, "rate_limit_error", "rate limited", { "retry-after": "2" }); }
      stats.messages++;
      stats.byModel = stats.byModel ?? {};
      stats.byModel[body.model] = (stats.byModel[body.model] ?? 0) + 1;
      if (body.fallbacks && /haiku/.test(body.model)) stats.haikuWithFallback = (stats.haikuWithFallback ?? 0) + 1;
      if (Math.random() < (mode.failRate ?? FAIL_RATE)) {
        stats.failsInjected++;
        return Math.random() < 0.5
          ? apiError(res, 429, "rate_limit_error", "rate limited", { "retry-after": "1" })
          : apiError(res, 529, "overloaded_error", "Overloaded");
      }
      const text = content.filter((b) => b.type === "text").map((b) => b.text).join("\n");
      recent.push({ model: body.model, system: String(body.system ?? "").slice(0, 2000), text: text.slice(0, 20000) });
      if (recent.length > 30) recent.shift();
      const out = /Find the student on each answer-sheet page/.test(text) ? identifyFrom(text)
        : /Improve one question of a paper/.test(text) ? assistFrom(text)
        : /Name the exact sub-topic of every question/.test(text) ? tagsFrom(text)
        : /Create a Fix-it practice plan/.test(text) ? practiceFrom(text)
        : /Write the re-teach brief/.test(text) ? briefFrom(text)
        : /Create an original question paper/.test(text) ? paperFrom(text)
        : /Transcribe this question paper/.test(text) ? importedPaper(content, /ANSWER KEY/.test(text))
        : evaluationFrom(text, content.filter((b) => b.type === "image").length || 1);
      if (mode.garbage > 0) { mode.garbage--; return setTimeout(() => streamText(res, body.model, "this is not json", body), 50); }
      inFlight++; stats.maxInFlight = Math.max(stats.maxInFlight ?? 0, inFlight);
      const wait = mode.latency ? rnd(mode.latency * 0.7, mode.latency * 1.3) : rnd(100, 600);
      return setTimeout(() => { inFlight--; streamText(res, body.model, JSON.stringify(out), body); }, wait);
    }
    apiError(res, 404, "not_found_error", `no route ${req.method} ${url.pathname}`);
  });
}).listen(PORT, () => console.log(`mock Claude on :${PORT} (fail rate ${FAIL_RATE})`));
