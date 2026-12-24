// "Teach again" report: the right topics in the right order, per class, for staff only, on screen, on a phone and on paper.
// Usage: npm -w web run build, then node scripts/e2e-teach.mjs [folder for screenshots]   (own server, throwaway data, no AI)
import { spawn } from "node:child_process";
import fs from "node:fs"; import os from "node:os"; import path from "node:path"; import { fileURLToPath } from "node:url";
import { createRequire } from "node:module"; import { DatabaseSync } from "node:sqlite";
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), ".."), { chromium } = createRequire(import.meta.url)("playwright");
const PORT = process.env.TEACH_PORT ?? "6310", BASE = `http://localhost:${PORT}`, DATA = fs.mkdtempSync(path.join(os.tmpdir(), "vv-teach-")), SHOTS = process.argv[2];
let pass = 0, fail = 0; const ok = (c, m) => { if (c) pass++; else { fail++; console.log("  ✗", m); } };
// No key and an address nothing listens on: the report has to work without any AI.
const server = spawn("node", ["--import", "tsx", "src/index.ts"], { cwd: path.join(ROOT, "server"), stdio: "ignore", env: { ...process.env, NODE_ENV: "production", JWT_SECRET: "test-secret-0123456789abcdef0123456789abcdef", DATA_DIR: DATA, PORT, ALLOW_SIGNUP: "true", PLATFORM_CLAUDE_KEY: "", ANTHROPIC_BASE_URL: "http://localhost:9" } });
const call = async (method, p, token, body) => { const r = await fetch(`${BASE}/api${p}`, { method, headers: { "Content-Type": "application/json", ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body && JSON.stringify(body) }); return { status: r.status, data: await r.json().catch(() => null) }; };
let browser;
try {
  for (let i = 0; i < 80 && !(await fetch(`${BASE}/api/health`).then((r) => r.ok, () => false)); i++) await new Promise((r) => setTimeout(r, 250));
  const T = (await call("POST", "/auth/register", null, { institute: "Teach School", name: "Head", email: "head@example.com", password: "Head-pass#2026" })).data.token;
  const other = (await call("POST", "/auth/register", null, { institute: "Other School", name: "Other", email: "other@example.com", password: "Head-pass#2026" })).data.token;
  const batch = async (name, csv) => { const id = (await call("POST", "/batches", T, { name, course: "CBSE" })).data.id; return { id, students: (await call("POST", "/students/bulk", T, { batch_id: id, csv })).data.created }; };
  const A = await batch("Class 10 A", [1, 2, 3, 4, 5, 6, 7, 8].map((n) => `Student ${n},${n}`).join("\n")), B = await batch("Class 10 B", "Bina Only,1"), empty = await batch("Class 9", "New One,1");
  const get = (q = "", tok = T) => call("GET", `/analytics/teach-again${q}`, tok);
  ok((await get()).data.batches.length === 0, "nothing marked yet: an empty report, not an error");
  const q = (id, topic, marks, text) => ({ id, type: "short", text, options: [], correct_option: null, numeric_answer: null, marks, negative_marks: 0, difficulty: "easy", topic, solution: `Worked solution of ${id}`, rubric: [{ step: "Right method", marks }] });
  const makeTest = async (title, subject, questions, batches, marks) => { // marks: { student name: { questionId: [awarded, mistake, note, blank] } }; full marks when left out
    const paper = (await call("POST", "/papers", T, { title, subject, duration_min: 60, sections: [{ name: "A", instructions: "", questions }] })).data;
    const id = (await call("POST", "/tests", T, { title, paper_id: paper.id, mode: "offline", batch_ids: batches })).data.id;
    const atts = (await call("GET", `/tests/${id}`, T)).data.attempts, db = new DatabaseSync(path.join(DATA, "vedavidya.db"));
    for (const [name, m] of Object.entries(marks)) {
      const ev = { questions: questions.map((x) => { const [got, mistake = "none", note = "", blank = false] = m[x.id] ?? [x.marks]; return { question_id: x.id, attempted: !blank, transcription: "", steps: [], marks_awarded: got, max_marks: x.marks, feedback: "", confidence: "high", mistake_type: mistake, mistake_note: note, annotations: [] }; }), strengths: [], gaps: [], overall_feedback: "", student_name_on_sheet: null };
      db.prepare("UPDATE attempts SET status = 'evaluated', evaluation = ?, score = ?, max_score = ? WHERE id = ?").run(JSON.stringify(ev), ev.questions.reduce((t, x) => t + x.marks_awarded, 0), questions.reduce((t, x) => t + x.marks, 0), atts.find((a) => a.student_name === name).id);
    }
    db.close(); return id;
  };
  const old = await makeTest("Old test", "Physics", [q("p1", "Motion", 5, "Define speed.")], [A.id], { "Student 1": { p1: [0, "concept", "Mixed up speed and distance"] }, "Student 2": { p1: [0, "concept", "mixed up speed and distance"] } });
  const half = [5, "incomplete"], c = { c1: [0, "concept", "Thought the tangent passes through the centre"], c2: [1, "concept", "Used the wrong theorem"], pr: half };
  const latest = await makeTest("Unit test 2", "Maths", [q("c1", "Circles", 4, "What is the angle between a tangent and the radius?"), q("c2", "circle ", 4, "Prove that tangents from an outside point are equal."), q("al", "Algebra", 4, "Solve $x^2 = 9$."), q("pr", "Probability", 10, "Two dice are thrown. Find the probability that the sum is 8.")], [A.id, B.id], {
    "Student 1": { ...c, c1: [0, "none", "", true], al: [3, "careless"], pr: [1, "concept", "Counted 36 as 12"] }, "Student 2": { ...c, pr: [1, "concept", "Counted 36 as 12"] }, "Student 3": c, "Student 4": c, "Student 5": { pr: half }, "Student 6": { pr: half }, "Student 7": { pr: half },
    "Bina Only": { al: [0, "concept"] } });

  let d = (await get(`?batch=${A.id}`)).data; const topic = (n) => d.topics.find((t) => t.topic.trim().toLowerCase().startsWith(n));
  ok(d.test === latest && d.used.length === 1 && d.marked === 7 && d.student_count === 8, "opens on the latest marked test, with how many of the class are marked");
  ok(d.topics.map((t) => `${t.topic.trim().toLowerCase().slice(0, 4)}:${t.action}`).join() === "circ:class,prob:group,alge:fine", "topics for the whole class first, then small groups, then fine ones");
  ok(topic("circ").lost === 28 && topic("circ").pct === 50 && topic("circ").weak.length === 4 && topic("circ").students === 7, "the topic spelled two ways is one, with the right marks");
  ok(topic("prob").lost === 43 && topic("prob").weak.map((s) => s.name).join() === "Student 1,Student 2" && d.lost === 72 && d.average === 53, "marks lost and weak students add up; exactly 50% isn't weak");
  ok(topic("circ").lost_share === 39 && topic("prob").lost_share === 60 && topic("alge").lost_share === 1, "shares of all lost marks");
  ok(topic("circ").questions[0].lost === 16 && topic("circ").questions[0].blank === 1 && topic("circ").questions[0].students_lost === 4 && topic("circ").questions[1].lost === 12, "the costliest question first, and who left it blank");
  ok(topic("circ").reasons[0].type === "concept" && topic("circ").reasons[0].lost === 24 && topic("circ").reasons[1].type === "not_attempted" && topic("circ").notes.length === 2, "the reasons, and each remark once");
  d = (await get(`?batch=${B.id}`)).data; ok(d.marked === 1 && topic("alge").action === "class" && topic("circ").action === "fine", "another class that sat the same test has its own report");
  d = (await get(`?test=${old}`)).data; ok(d.batch === A.id && d.used[0] === old && d.topics[0].notes.length === 1, "opened from a test: that test and its class; the same remark is shown once");
  d = (await get(`?test=${latest}`)).data; ok(d.batch === A.id && (await get()).data.batch === A.id, "when two classes sat it, opens on the one with more marked sheets");
  d = (await get(`?batch=${A.id}&test=recent`)).data; ok(d.used.length === 2 && d.topics.length === 4 && d.subjects.join() === "Maths,Physics", "recent tests together");
  d = (await get(`?batch=${A.id}&test=recent&subject=Physics`)).data; ok(d.used.join() === old && d.topics.length === 1, "one subject only");
  d = (await get(`?batch=${empty.id}`)).data; ok(d.topics.length === 0 && d.average === null, "a class with nothing marked");
  const stu = (await call("POST", "/auth/login", null, { identifier: A.students[0].username, password: A.students[0].password })).data.token;
  ok((await get("", stu)).status === 403 && (await get("", null)).status === 401, "students and visitors can't open it");
  ok((await get(`?batch=${A.id}`, other)).status === 404 && (await get(`?test=${latest}`, other)).status === 404 && (await get("", other)).data.batches.length === 0, "another school can't open it");
  ok((await get("?test=nope")).status === 404, "an unknown test is refused");

  // ---- On screen
  browser = await chromium.launch(); const errors = [];
  const open = async (tok, url, width) => { const x = await browser.newContext({ viewport: { width, height: 900 }, deviceScaleFactor: 2 }), pg = await x.newPage(); pg.setDefaultTimeout(8000); pg.on("pageerror", (e) => errors.push(e.message)); await pg.goto(`${BASE}/login`); await pg.evaluate((t) => localStorage.setItem("vedavidya_token", t), tok); await pg.goto(BASE + url); return pg; };
  const shot = async (pg, n) => { if (SHOTS) { fs.mkdirSync(SHOTS, { recursive: true }); await pg.waitForTimeout(700); await pg.screenshot({ path: path.join(SHOTS, `${n}.png`), fullPage: true }); } };
  const fits = (pg) => pg.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1);
  const p = await open(T, `/app/tests/${latest}`, 1200); await p.getByRole("link", { name: "What to teach again" }).click(); await p.getByRole("heading", { name: "Teach again" }).waitFor();
  const card = p.locator('section[data-topic^="circle" i]'), text = await card.innerText();
  ok(/Teach the whole class/.test(text) && /28 marks lost/.test(text) && /4 of 7 students below 50%/.test(text) && /1 left it blank/.test(text) && /Concept not clear: 24 marks, 4 students/.test(text), "the card says what, how much and why");
  await shot(p, "teach-desktop"); await card.getByText("Show solution").first().click(); ok(await card.getByText("Worked solution of c1").isVisible(), "the solution opens");
  await p.getByLabel("Test", { exact: true }).selectOption("recent"); await p.locator('section[data-topic="Motion"]').waitFor(); ok(await p.getByLabel("Subject").isVisible(), "several tests together, with a subject filter");
  await p.getByLabel("Class", { exact: true }).selectOption(B.id); await p.getByText("Class 10 B · Unit test 2").waitFor(); ok(await p.locator('section[data-topic="Algebra"]').isVisible(), "switching the class");
  await p.goto(`${BASE}/app/teach-again?batch=${A.id}`); await card.waitFor(); await p.emulateMedia({ media: "print" });
  ok(!(await p.getByLabel("Class", { exact: true }).isVisible()) && !(await p.getByRole("button", { name: "Print" }).isVisible()) && !(await p.locator(".side").isVisible()) && await card.isVisible(), "on paper: the report without menus and buttons"); await shot(p, "teach-print"); if (SHOTS) await p.pdf({ path: path.join(SHOTS, "teach.pdf"), format: "A4", margin: { top: "12mm", bottom: "12mm", left: "10mm", right: "10mm" } });
  const m = await open(T, `/app/teach-again?batch=${A.id}`, 390); await m.locator('section[data-topic^="circle" i]').waitFor(); ok(await fits(m), "fits a phone"); await shot(m, "teach-phone");
  await m.locator('section[data-topic^="circle" i]').getByRole("link", { name: /Student 1/ }).click(); await m.getByText("What to practise").waitFor(); ok(true, "a student's name opens their profile");
  // Answers to check on the test page: one click keeps Sonnet's marks where it already marked again, and the switch is there in Mixed mode.
  { const db = new DatabaseSync(path.join(DATA, "vedavidya.db")), a = db.prepare("SELECT id, evaluation, score FROM attempts WHERE test_id = ? AND score IS NOT NULL ORDER BY id LIMIT 1").get(latest), ev = JSON.parse(a.evaluation);
    Object.assign(ev.questions[0], { needs_review: true, second_check: "changed", check_note: "Two AI checks disagreed" }); Object.assign(ev.questions[1], { needs_review: true, second_check: "failed", check_note: "Not found" });
    db.prepare("UPDATE attempts SET evaluation = ? WHERE id = ?").run(JSON.stringify(ev), a.id); db.close();
    ok((await call("POST", `/tests/${latest}/accept-second-check`, stu, {})).status === 403 && (await call("POST", `/tests/${latest}/accept-second-check`, other, {})).status === 404, "students and other schools can't clear checks");
    const c = await open(T, `/app/tests/${latest}`, 390); await c.getByText("Sonnet already marked 1 of these again").waitFor(); ok(await fits(c), "the button fits a phone"); ok(!/\n0\s*(\n|$)/.test(await c.locator(".page-title").innerText()), "no stray 0 in the header before results are out"); await shot(c, "accept-phone");
    await c.getByRole("button", { name: "Use Sonnet's marks for it" }).click(); await c.getByText("1 still needs your check").waitFor(); await c.getByRole("button", { name: /Use Sonnet's marks/ }).waitFor({ state: "detached" });
    const after = (await call("GET", `/attempts/${a.id}`, T)).data; ok(after.score === a.score && after.evaluation.questions.filter((x) => x.needs_review).length === 1, "the mark stays, and what Sonnet couldn't settle is still asked");
    const w = await open(T, "/app/settings", 1200), box = w.getByLabel(/Let Sonnet decide doubtful answers/); if (!(await box.waitFor({ timeout: 2500 }).then(() => true, () => false))) await w.getByText(/^AI engine$/).first().click(); await box.waitFor(); ok(!(await box.isChecked()), "off to start with"); await box.click(); await w.getByText("Sonnet now decides doubtful answers.").waitFor(); ok(await box.isChecked() && (await call("GET", "/settings/ai", T)).data.settle_doubts === true, "the switch works in Mixed mode"); await shot(w, "switch"); }
  ok(!errors.length, `no page errors ${errors.join("; ")}`);
} catch (e) { fail++; console.log("  ✗ stopped:", e.stack); }
finally { await browser?.close(); server.kill("SIGKILL"); fs.rmSync(DATA, { recursive: true, force: true }); }
console.log(fail ? `✗ ${fail} teach-again checks failed, ${pass} passed` : `✓ ${pass} teach-again checks passed`); process.exit(fail ? 1 : 0);
